// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  assertThrows,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { prepareWorkspaceMigration } from "../data/migrate/migration.ts";
import type { TWorkspaceID } from "../utils/type.ts";
import { WORKSPACE_DATA_PREF_NAME } from "../utils/workspaces-static-names.ts";

const empty = {
  defaultID: "00000000-0000-0000-0000-000000000000",
  data: [],
  order: [],
};
const id = "00000000-0000-0000-0000-000000000001" as TWorkspaceID;
const legacy = {
  name: "PF11",
  userContextId: 7,
  isSelected: null,
  isDefault: true,
};
const entries = new Map([[id, legacy]]);
const current = JSON.stringify({
  defaultID: id,
  data: [[id, { ...legacy, name: "Other window" }]],
  order: [id],
});

function fixture(bytes: string | null = JSON.stringify(empty)) {
  const prefs = {
    bytes,
    ready: true,
    writes: 0,
    saves: 0,
    PREF_INVALID: 0 as const,
    getPrefType: () => prefs.bytes === null ? 0 : 32,
    getStringPref: () => prefs.bytes ?? "",
    setStringPref(key: string, value: string) {
      assertEquals(key, WORKSPACE_DATA_PREF_NAME, "migration targets v4");
      prefs.bytes = value;
      prefs.writes++;
    },
    savePrefFile() {
      prefs.saves++;
    },
  };
  const commit = prepareWorkspaceMigration(() => prefs.ready, prefs);
  return { prefs, commit };
}

function preserveNewerDestination() {
  for (
    const value of [current, JSON.stringify({ ...empty, future: true }), "{"]
  ) {
    assertEquals(fixture(value).commit, null, "existing v4 takes precedence");
  }
  for (const replacement of [current, null, "{"]) {
    const { prefs, commit } = fixture();
    assert(commit, "empty destination allows preparation");
    prefs.bytes = replacement;
    assert(!commit(id, entries, [id]), "stale migration must retain PF11");
    assertEquals(prefs.writes, 0, "changed v4 is never overwritten");
  }
  const { prefs, commit } = fixture();
  assert(commit, "prepare while active");
  prefs.ready = false;
  assert(!commit(id, entries, [id]), "late completion after shutdown");
  assertEquals(prefs.writes, 0, "shutdown prevents writes");
}

function publishWholeStore() {
  for (const before of [null, JSON.stringify(empty)]) {
    const { prefs, commit } = fixture(before);
    assert(commit, "first-run destination allows migration");
    assert(!commit(null, new Map(), []), "no matching tabs must retain PF11");
    const invalid = new Map([[id, { ...legacy, userContextId: -1 }]]);
    assert(!commit(id, invalid, [id]), "never publish an unreadable v4 store");
    assert(commit(id, entries, [id]), "compatible migration succeeds");
    assertEquals(prefs.writes, 1, "observers never see partial records");
    assertEquals(prefs.saves, 1, "request a save before legacy removal");
    assertEquals(
      prefs.bytes,
      JSON.stringify({ defaultID: id, data: [[id, legacy]], order: [id] }),
      "container and workspace fields survive",
    );
  }
}

function verifyBeforeRemoval() {
  const { prefs, commit } = fixture();
  assert(commit, "prepare migration");
  prefs.setStringPref = () => {
    prefs.bytes = current;
  };
  assert(!commit(id, entries, [id]), "a competing observer keeps PF11");
  assertEquals(prefs.saves, 0, "do not save a competing update");

  const changed = fixture();
  assert(changed.commit, "prepare migration");
  changed.prefs.savePrefFile = () => {
    changed.prefs.bytes = current;
  };
  assert(!changed.commit(id, entries, [id]), "check again after save");

  const failed = fixture();
  const publish = failed.commit;
  assert(publish, "prepare migration");
  failed.prefs.savePrefFile = () => {
    throw new Error("disk full");
  };
  assertThrows(() => publish(id, entries, [id]), "save errors stop removal");
}

function canceledDuringRead(writes: number, saves: number) {
  const { prefs, commit } = fixture();
  assert(commit, "prepare migration");
  const read = prefs.getStringPref;
  prefs.getStringPref = () => {
    const value = read();
    // A restore can revoke admission while the getter still returns
    // exactly the expected destination bytes.
    if (prefs.writes === writes && prefs.saves === saves) prefs.ready = false;
    return value;
  };
  const remove = commit(id, entries, [id]);
  assert(!prefs.ready, "canceled during the intended read");
  assertEquals(prefs.writes, writes, "no publication after cancellation");
  assertEquals(prefs.saves, saves, "no save after cancellation");
  assert(!remove, "no authorization to remove PF11 after cancellation");
  assertEquals(
    prefs.bytes,
    writes
      ? JSON.stringify({ defaultID: id, data: [[id, legacy]], order: [id] })
      : JSON.stringify(empty),
    "leave already published bytes intact",
  );
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceMigrationRecovery.test.ts", [
    { name: "preserve current or replaced v4", fn: preserveNewerDestination },
    { name: "publish a single complete store", fn: publishWholeStore },
    { name: "retain PF11 on write or save conflict", fn: verifyBeforeRemoval },
    {
      name: "cancel on v4 read before publication",
      fn: () => canceledDuringRead(0, 0),
    },
    {
      name: "cancel on v4 read before save",
      fn: () => canceledDuringRead(1, 0),
    },
    {
      name: "cancel on v4 read before legacy removal",
      fn: () => canceledDuringRead(1, 1),
    },
  ]);
}
