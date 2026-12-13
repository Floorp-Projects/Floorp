// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { createRoot } from "solid-js";
import {
  configStore,
  createConfig,
  setConfigStore,
  workspaceConfigReady,
} from "../data/config.ts";
import {
  createWorkspacesData,
  workspaceDataReady,
  workspacesDataStore,
} from "../data/data.ts";
import { createWorkspacePreference } from "../data/preference.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACED_CONFIG_PREF_NAME,
} from "../utils/workspaces-static-names.ts";

function mount<T>(create: () => T) {
  return createRoot((dispose) => ({ state: create(), dispose }));
}

function distinguishMissingFromReadFailure() {
  const key = "nora.test.workspaces." + Services.uuid.generateUUID().toString();
  const mountSettings = () =>
    mount(() =>
      createWorkspacePreference(
        key,
        { enabled: true },
        (input) =>
          input && typeof input === "object" && "enabled" in input &&
            typeof input.enabled === "boolean"
            ? { enabled: input.enabled }
            : null,
      )
    );
  try {
    const fresh = mountSettings();
    try {
      assert(
        fresh.state[2](),
        "an absent pref permits first-run initialization",
      );
      assertEquals(
        Services.prefs.getStringPref(key),
        '{"enabled":true}',
        "first run persists the initial value",
      );
      Services.prefs.clearUserPref(key);
      fresh.state[1]("enabled", false);
      assert(
        !Services.prefs.prefHasUserValue(key),
        "the old store cannot undo an external clear",
      );
    } finally {
      fresh.dispose();
    }

    Services.prefs.setBoolPref(key, false);
    const unreadable = mountSettings();
    try {
      assert(
        !unreadable.state[2](),
        "a pref with the wrong type is unavailable",
      );
      unreadable.state[1]("enabled", false);
      assertEquals(
        Services.prefs.getBoolPref(key),
        false,
        "the original pref survives a failed string read",
      );
    } finally {
      unreadable.dispose();
    }
  } finally {
    Services.prefs.clearUserPref(key);
  }
}

// Another window can replace the preference between initialization and a local
// change. Exercise the real pref observer and persistence effect together.
async function preserveUnreadableStore() {
  const key = WORKSPACE_DATA_PREF_NAME;
  const original = Services.prefs.getStringPref(key);
  const originalId = workspacesDataStore.defaultID;
  const existing = mount(createWorkspacesData);
  const [store, setStore, ready] = existing.state;
  try {
    assert(ready(), "the original workspace store is readable");
    const legacy = { name: "Existing", userContextId: 0 };
    const withData = (data: unknown) =>
      JSON.stringify({ defaultID: originalId, order: [originalId], data });
    for (
      const unreadable of [
        "{incomplete",
        JSON.stringify({ order: [], data: [] }),
        withData(null),
        withData([[originalId, legacy], [originalId, {
          ...legacy,
          name: "second",
        }]]),
        // A stale default must never promote an invalid map key to defaultID.
        withData([["invalid-key", legacy]]),
        withData([[originalId, {}]]),
        withData([[originalId, { ...legacy, isDefault: "true" }]]),
        ...["7", -1, 1.5, 0x100000000].map((userContextId) =>
          withData([[originalId, { ...legacy, userContextId }]])
        ),
      ]
    ) {
      Services.prefs.setStringPref(key, unreadable);
      assert(!ready() && !workspaceDataReady(), "all observers block writes");
      const fresh = mount(createWorkspacesData);
      try {
        assert(
          !fresh.state[2](),
          "an unreadable store blocks new workspace startup",
        );
      } finally {
        fresh.dispose();
      }
      assertEquals(
        workspacesDataStore.defaultID,
        originalId,
        "failed reads keep the last good in-memory state",
      );
      setStore("order", (order) => [...order, originalId]);
      await Promise.resolve();
      assertEquals(
        Services.prefs.getStringPref(key),
        unreadable,
        "the active window cannot overwrite an unreadable store",
      );
      Services.prefs.setStringPref(key, original);
      assert(
        ready() && workspaceDataReady(),
        "a readable external replacement recovers",
      );
      assertEquals(
        store.order.length,
        workspacesDataStore.order.length,
        "a stale edit is discarded",
      );
    }
    // Older v4 entries can omit the flags and icon. Keep opaque fields intact.
    const compatible = withData([[originalId, {
      ...legacy,
      extra: "preserved",
    }]]);
    Services.prefs.setStringPref(key, compatible);
    assert(ready() && workspaceDataReady(), "legacy records remain readable");
    assertEquals(
      Services.prefs.getStringPref(key),
      compatible,
      "valid older entries are not normalized on read",
    );
  } finally {
    existing.dispose();
    Services.prefs.setStringPref(key, original);
  }
}

function preserveActiveStoreOnEmptyReplacement() {
  const key = WORKSPACE_DATA_PREF_NAME;
  const original = Services.prefs.getStringPref(key);
  const id = "10000000-0000-0000-0000-000000000001";
  const populated = JSON.stringify({
    defaultID: id,
    data: [[id, { name: "Fixture", userContextId: 0 }]],
    order: [id],
  });
  const empty = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  try {
    Services.prefs.setStringPref(key, populated);
    const live = mount(createWorkspacesData);
    try {
      const [store, , ready] = live.state;
      Services.prefs.setStringPref(key, empty);
      assert(
        !ready(),
        "the active store pauses on external loss of all records",
      );
      assertEquals(
        store.defaultID,
        id,
        "reactive readers keep the last known default",
      );
      assertEquals(
        Services.prefs.getStringPref(key),
        empty,
        "preserve external bytes",
      );
      const fresh = mount(createWorkspacesData);
      try {
        assert(fresh.state[2](), "first load can still read the initial stub");
      } finally {
        fresh.dispose();
      }
      Services.prefs.setStringPref(key, populated);
      assert(ready(), "a populated replacement resumes the live store");
    } finally {
      live.dispose();
    }
  } finally {
    Services.prefs.setStringPref(key, original);
  }
}

function preserveCompatibleFields() {
  const key = WORKSPACED_CONFIG_PREF_NAME;
  const original = Services.prefs.getStringPref(key);
  const extra = { data: { label: "retained" } };
  const partial = JSON.stringify(
    { extra, closePopupAfterClick: false },
    null,
    2,
  );
  try {
    Services.prefs.setStringPref(key, partial);
    const fresh = mount(createConfig);
    try {
      assert(
        fresh.state[2](),
        "older partial settings with additional fields are readable",
      );
      assertEquals(
        Services.prefs.getStringPref(key),
        partial,
        "reads do not rewrite settings",
      );
      fresh.state[1]("closePopupAfterClick", true);
      const updated = JSON.parse(Services.prefs.getStringPref(key));
      assertEquals(updated.closePopupAfterClick, true, "new settings persist");
      assertEquals(
        updated.extra.data.label,
        "retained",
        "unknown fields are preserved",
      );
    } finally {
      fresh.dispose();
    }
  } finally {
    Services.prefs.setStringPref(key, original);
  }
}

async function preserveUnreadableConfig() {
  const key = WORKSPACED_CONFIG_PREF_NAME;
  const original = Services.prefs.getStringPref(key);
  const oldValue = configStore.closePopupAfterClick;
  try {
    for (const unreadable of ["{", '{"closePopupAfterClick":"invalid"}']) {
      Services.prefs.setStringPref(key, unreadable);
      assert(!workspaceConfigReady(), "unreadable config suspends persistence");
      const fresh = mount(createConfig);
      try {
        assert(
          !fresh.state[2](),
          "an unreadable config blocks new workspace startup",
        );
      } finally {
        fresh.dispose();
      }
      setConfigStore("closePopupAfterClick", !oldValue);
      await Promise.resolve();
      assertEquals(
        Services.prefs.getStringPref(key),
        unreadable,
        "the active window cannot overwrite unreadable settings",
      );
      Services.prefs.setStringPref(key, original);
      assertEquals(
        configStore.closePopupAfterClick,
        oldValue,
        "settings recovered",
      );
    }
    setConfigStore("closePopupAfterClick", !oldValue);
    await Promise.resolve();
    assert(
      JSON.parse(Services.prefs.getStringPref(key)).closePopupAfterClick ===
        !oldValue,
      "a valid replacement permits subsequent edits",
    );
  } finally {
    Services.prefs.setStringPref(key, original);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspacePreferenceRecovery.test.ts", [
    {
      name: "only a missing preference uses first-run defaults",
      fn: distinguishMissingFromReadFailure,
    },
    { name: "protect a replaced workspace store", fn: preserveUnreadableStore },
    {
      name: "empty replacement is not first run",
      fn: preserveActiveStoreOnEmptyReplacement,
    },
    {
      name: "preserve fields added by other versions",
      fn: preserveCompatibleFields,
    },
    {
      name: "protect replaced workspace settings",
      fn: preserveUnreadableConfig,
    },
  ]);
}
