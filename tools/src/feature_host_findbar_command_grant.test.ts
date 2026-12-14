// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { FindbarCommandGrant } from "../../browser-features/modules/modules/feature-host/FindbarCommandGrant.ts";

const mode = "nora.startup.mode";
const feature = "nora.dev.findbar_placement_feature";
const process = "nora.dev.findbar_placement_process";
type Observer = (subject: unknown, topic: string, key: string) => void;

function fixture() {
  const observers = new Map<string, Observer>();
  const values = new Map<string, boolean | string>([
    [mode, "test"],
    [feature, true],
    [process, true],
  ]);
  const removed: string[] = [];
  const faults = { add: "", remove: "", read: "", duringRead: () => {} };
  function set(key: string, value: boolean | string) {
    values.set(key, value);
    for (const [name, observe] of observers) {
      if (key.startsWith(name)) observe(null, "nsPref:changed", key);
    }
  }
  const grant = new FindbarCommandGrant({
    addObserver(key, observe) {
      assert(!observers.has(key));
      observers.set(key, observe);
      if (key === faults.add) throw Error("partial registration");
    },
    removeObserver(key, observe) {
      removed.push(key);
      assertEquals(observers.get(key), observe);
      if (key === faults.remove) throw Error("unconfirmed detach");
      observers.delete(key);
    },
    getStringPref(key) {
      return String(values.get(key));
    },
    getBoolPref(key) {
      if (key === faults.read) throw Error("unreadable");
      const result = values.get(key) === true;
      faults.duringRead();
      return result;
    },
  }, process);
  return { grant, set, faults, removed, observers };
}

for (const key of [feature, process, mode]) {
  Deno.test("Findbar proposals cannot cross the lifetime of " + key, () => {
    const { grant, observers, set } = fixture();
    assertEquals(observers.size, 0);
    const held = Array.from({ length: 128 }, () => grant.capture());
    assertEquals(observers.size, 3);
    set(key + ".sibling", false);
    assert(held.every((check) => check?.()));
    set(key, key === mode ? "production" : false);
    assertEquals(grant.capture(), undefined);
    set(key, key === mode ? "dev" : true);
    const fresh = grant.capture();
    assert(fresh?.() && held.every((check) => check?.() === false));
    assert(grant.close() && grant.close());
    assertEquals(observers.size, 0);
    assert(!fresh?.());
    assertEquals(grant.capture(), undefined);
  });
}

Deno.test("an unreadable or reentered policy cannot revive a Findbar proposal", () => {
  const { grant, set, faults } = fixture();
  const old = grant.capture()!;
  faults.read = feature;
  assert(!old());
  faults.read = "";
  assert(!old());
  const current = grant.capture()!;
  faults.duringRead = () => {
    faults.duringRead = () => {};
    set(feature, false);
    set(feature, true);
  };
  assert(!current());
  assert(grant.capture()?.());
  assert(grant.close());
});

Deno.test("failed registration unwinds even a partially attached observer", () => {
  const { grant, faults, observers } = fixture();
  faults.add = feature;
  assertEquals(grant.capture(), undefined);
  assertEquals(observers.size, 0);
  assert(grant.close());
});

Deno.test("an unconfirmed detach retires proposals and still removes peers", () => {
  const { grant, faults, observers, removed } = fixture();
  const current = grant.capture()!;
  faults.remove = feature;
  assert(!grant.close());
  assert(!current());
  assertEquals(removed.length, 3);
  assertEquals([...observers.keys()], [feature]);
  assertEquals(grant.capture(), undefined);
});
