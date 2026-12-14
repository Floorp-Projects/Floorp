/// <reference lib="dom" />
// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import type { WorkspacesFormData } from "../../browser-features/pages-settings/src/types/pref.ts";

// Use the real about:hub settings adapter and its direct preference RPC.
// Only the document URL and the Gecko preference service are substituted.
function substitute(name: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  return {
    [Symbol.dispose]() {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    },
  };
}

async function adapter() {
  using _url = substitute("location", new URL("about:hub"));
  return await import(
    "../../browser-features/pages-settings/src/app/workspaces/dataManager.ts"
  );
}
const { getWorkspaceSettings: load, saveWorkspaceSettings } = await adapter();
const save: (
  form: WorkspacesFormData,
  previous: WorkspacesFormData,
) => Promise<void | null> = saveWorkspaceSettings;

const config = "floorp.workspaces.v4.config";
const enabled = "floorp.workspaces.enabled";
const marker = "synthetic-user-text";
const original = {
  manageOnBms: false,
  showWorkspaceNameOnToolbar: false,
  closePopupAfterClick: true,
  exitOnLastTabClose: false,
};

function fixture(raw: string | number | undefined = JSON.stringify(original)) {
  const values = new Map<string, string | boolean | number>([
    [config, raw],
    [enabled, true],
  ]);
  const writes: string[] = [];
  const write = (name: string, value: string | boolean) => {
    values.set(name, value);
    writes.push(name);
  };
  const prefs = {
    PREF_INVALID: 0,
    PREF_STRING: 32,
    PREF_INT: 64,
    PREF_BOOL: 128,
    getPrefType(name: string) {
      switch (typeof values.get(name)) {
        case "boolean":
          return 128;
        case "string":
          return 32;
        case "number":
          return 64;
        default:
          return 0;
      }
    },
    getBoolPref: (name: string) => values.get(name),
    getStringPref: (name: string) => values.get(name),
    setBoolPref: write,
    setStringPref: write,
  };
  return { ...substitute("Services", { prefs }), values, prefs, writes };
}

for (
  const [name, raw] of [
    ["invalid JSON", marker],
    ["empty string", ""],
    ["array", "[]"],
    ["null", "null"],
    ["wrong preference type", 1],
    ["future value", '{"manageOnBms":{"unsupported":true}}'],
    ["invalid toolbar choice", '{"showWorkspaceNameOnToolbar":0}'],
    ["invalid close choice", '{"closePopupAfterClick":"false"}'],
    ["invalid exit choice", '{"exitOnLastTabClose":null}'],
  ] as const
) {
  Deno.test(
    "Workspace settings preserve " + name + " on load and queued save",
    async () => {
      using t = fixture();
      const form = await load();
      assert(form);
      t.values.set(config, raw);
      const result = await save(
        { ...form, enabled: false, manageOnBms: true },
        form,
      );
      assertEquals(t.writes, []);
      assertEquals(t.values.get(config), raw);
      assertEquals(t.values.get(enabled), true);
      assertEquals(result, null);
      assertEquals(await load(), null);
    },
  );
}

Deno.test("Workspace settings never log invalid preference contents", async () => {
  using _t = fixture(marker);
  const logged: unknown[] = [];
  const error = console.error;
  try {
    console.error = (...args) => logged.push(...args);
    await load();
  } finally {
    console.error = error;
  }
  assert(!logged.some((value) => String(value).includes(marker)));
});

Deno.test("Workspace enabled is separate from compatible v4 extras", async () => {
  const futureKey = { keep: [1, 2] };
  using t = fixture(JSON.stringify({ ...original, enabled: false, futureKey }));
  const form = await load();
  assert(form);
  assertEquals(form, { ...original, enabled: true });
  assertEquals(await save({ ...form, manageOnBms: true }, form), undefined);
  assertEquals(t.writes, [config]);
  assertEquals(JSON.parse(String(t.values.get(config))), {
    ...original,
    manageOnBms: true,
    enabled: false,
    futureKey,
  });
  assertEquals(t.values.get(enabled), true);
});

Deno.test("Workspace enabled-only edits leave the original config bytes alone", async () => {
  const raw = ' { "futureKey": 23, "manageOnBms": true } ';
  using t = fixture(raw);
  const form = await load();
  assert(form && form.manageOnBms);
  assertEquals(await save({ ...form, enabled: false }, form), undefined);
  assertEquals(t.writes, [enabled]);
  assertEquals(t.values.get(config), raw);
  assertEquals(t.values.get(enabled), false);
});

Deno.test("Workspace settings initialize only absent bytes and preserve later edits", async () => {
  using t = fixture();
  t.values.delete(config);
  const form = await load();
  assert(form);
  const first = { ...form, manageOnBms: true };
  assertEquals(await save(first, form), undefined);
  assertEquals(JSON.parse(String(t.values.get(config))).manageOnBms, true);
  t.values.set(
    config,
    JSON.stringify({ ...original, manageOnBms: false, futureKey: 42 }),
  );
  t.values.set(enabled, false);
  assertEquals(
    await save({ ...first, exitOnLastTabClose: true }, first),
    undefined,
  );
  assertEquals(JSON.parse(String(t.values.get(config))), {
    ...original,
    exitOnLastTabClose: true,
    futureKey: 42,
  });
  assertEquals(t.values.get(enabled), false);
});

Deno.test("Workspace settings refuse a replacement during a pending save", async () => {
  using t = fixture();
  const form = await load();
  assert(form);
  t.prefs.getStringPref = (name) => {
    const value = t.values.get(name);
    if (name === config) t.values.set(config, marker);
    return value;
  };
  const result = await save(
    { ...form, manageOnBms: true, enabled: false },
    form,
  );
  assertEquals(t.writes, []);
  assertEquals(t.values.get(config), marker);
  assertEquals(result, null);
});

Deno.test("Workspace retry rechecks the current bytes after a preference fault", async () => {
  using t = fixture();
  const form = await load();
  assert(form);
  const edit = { ...form, manageOnBms: true };
  const get = t.prefs.getStringPref;
  const set = t.prefs.setStringPref;
  const unavailable = () => {
    throw new Error(marker);
  };
  t.prefs.getStringPref = unavailable;
  assertEquals(await load(), null);
  assertEquals(await save(edit, form), null);
  t.prefs.getStringPref = get;
  t.prefs.setStringPref = unavailable;
  assertEquals(await save(edit, form), null);
  assertEquals(t.writes, []);
  t.prefs.setStringPref = set;
  t.values.set(config, JSON.stringify({ ...original, futureKey: 42 }));
  assertEquals(await save(edit, form), undefined);
  assertEquals(JSON.parse(String(t.values.get(config))), {
    ...original,
    manageOnBms: true,
    futureKey: 42,
  });
});

Deno.test("Workspace pending enable changes cannot replace a different pref type", async () => {
  using t = fixture();
  const form = await load();
  assert(form);
  t.values.set(enabled, marker);
  assertEquals(await load(), null);
  assertEquals(await save({ ...form, enabled: false }, form), null);
  assertEquals(t.writes, []);
  assertEquals(t.values.get(enabled), marker);
});
