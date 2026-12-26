// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";

// Exercise the code carried in the Runtime patches. runtime_compatibility and
// workspace_last_tab_patch separately assert parity with the local builds.
const common = ".github/patches/floorp-runtime/common/";
const lazy = { PrivateBrowsingUtils: { isWindowPrivate: (w: unknown) => w } };

async function firstHunk(file: string) {
  const patch = await Deno.readTextFile(common + file);
  const hunk = patch.split(/^@@[^\n]*\n/m)[1];
  assert(hunk);
  return hunk.split("\n").filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1)).join("\n");
}

Deno.test("Private restore neither inherits workspace labels nor reads the ordinary default", async () => {
  const code = await firstHunk("tab-state-and-split-view.patch");
  const restore = new Function(
    "lazy",
    "Services",
    "tabData",
    "const tabDataList = [tabData], i = 0;\n" + code +
      "\nreturn [floorpWorkspaceId || null, floorpLastShowWorkspaceId || null, floorpSSB || null];",
  );
  let reads = 0;
  const services = {
    prefs: {
      getBoolPref(key: string, fallback: boolean) {
        assertEquals(key, "floorp.workspaces.enabled");
        assertEquals(fallback, true);
        return true;
      },
      getStringPref(key: string) {
        assertEquals(key, "floorp.workspaces.v4.store");
        reads++;
        return JSON.stringify({ defaultID: "ordinary" });
      },
    },
  };
  const apply = (documentGlobal: boolean, data: object) =>
    restore.call({ documentGlobal }, lazy, services, data);
  const legacy = {
    floorpWorkspaceId: "stored",
    floorpLastShowWorkspaceId: "shown",
    floorpSSB: "site",
  };
  assertEquals(apply(true, {}), [null, null, null]);
  assertEquals(apply(true, legacy), [null, null, "site"]);
  assertEquals(reads, 0);
  assertEquals(apply(false, legacy), ["stored", "shown", "site"]);
  for (const floorpDisableHistory of [true, "true"]) {
    assertEquals(apply(false, { ...legacy, floorpDisableHistory }), [
      null,
      null,
      null,
    ]);
  }
  assertEquals(reads, 0);
  assertEquals(apply(false, { hidden: true }), [null, null, null]);
  assertEquals(reads, 0);
  assertEquals(apply(false, {}), ["ordinary", null, null]);
  assertEquals(reads, 1);
});

Deno.test("stale Private workspace labels cannot override native last-tab behavior", async () => {
  const code = await firstHunk("workspace-last-tab.patch");
  const close = new Function(
    "lazy",
    "Services",
    "aTab",
    "closeWindow",
    code + "\nreturn closeWindow;",
  );
  const services = { prefs: { getBoolPref: () => true } };
  const closing = { getAttribute: () => "a" };
  const other = { isOpen: true, hidden: true, getAttribute: () => "b" };
  const apply = (documentGlobal: boolean, initial = true) =>
    close.call(
      { documentGlobal, tabs: [closing, other] },
      lazy,
      services,
      closing,
      initial,
    );
  assertEquals(apply(true), true);
  assertEquals(apply(true, false), false);
  assertEquals(apply(false), false);
  const unavailable = {
    PrivateBrowsingUtils: {
      isWindowPrivate() {
        throw new Error("window gone");
      },
    },
  };
  for (const initial of [true, false]) {
    assertEquals(
      close.call(
        { tabs: [closing, other] },
        unavailable,
        services,
        closing,
        initial,
      ),
      initial,
    );
  }
});
