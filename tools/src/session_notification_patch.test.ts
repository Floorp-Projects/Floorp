// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";

Deno.test("closed tab changes precede the matching final flush exactly once", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/session-closed-tab-notification.patch",
  );
  const packed = await Deno.readTextFile(
    "tools/patches/browser-modules-sessionstore-closed-tab-notification.patch",
  );
  const path = "browser/components/sessionstore/SessionStore.sys.mjs";
  assertEquals(packed, source.replaceAll(path, "moz-src/" + path));

  // Use the actual patched method and both call sites, with a controllable
  // timer queue. No sleeping or retries are needed to exercise both orders.
  const hunks = source.split(/^@@.*@@.*$/m).slice(1).map((hunk) =>
    hunk.split("\n").filter((line) => !line.startsWith("-"))
      .map((line) => line.slice(1)).join("\n")
  );
  const [lookup, flush, close, change] = hunks;
  assert(lookup.includes("this.#closingTabMap.get(permanentKey)"));
  assert(flush.includes("NOTIFY_BROWSER_SHUTDOWN_FLUSH"));
  assert(
    close.includes("this.#closingTabMap.get(tab.linkedBrowser.permanentKey)"),
  );
  const method = change.slice(
    change.indexOf("#notifyOfClosedObjectsChange("),
    change.lastIndexOf("}") + 1,
  );
  const beforeFlush = flush.slice(
    flush.indexOf("closingTab?.notifyClosedTab"),
    flush.indexOf("Services.obs.notifyObservers"),
  );
  const events: string[] = [];
  const timers: (() => void)[] = [];
  const store = new Function(
    "timers",
    "events",
    `
    const lazy = { setTimeout(callback) { timers.push(callback); } };
    const NOTIFY_CLOSED_OBJECTS_CHANGED = "change";
    const Services = { obs: { notifyObservers(_, topic) { events.push(topic); } } };
    return new class {
      #closedObjectsChanged = false;
      ${method}
      close(closingTab, changed = true) {
        this.#closedObjectsChanged = changed;
        ${close.match(/this\.#notifyOfClosedObjectsChange\(closingTab\);/)?.[0]}
      }
      finish(closingTab) {
        ${beforeFlush}
        events.push("flush");
      }
    }();
  `,
  )(timers, events);
  const a = {}, b = {};
  store.close(a);
  store.close(b);
  store.finish(b);
  assertEquals(events, ["change", "flush"]);
  timers.shift()!();
  store.finish(a);
  timers.shift()!();
  assertEquals(events, ["change", "flush", "change", "flush"]);
  store.close({}, false);
  assertEquals(timers.length, 0);
  store.close({});
  store.close(null);
  assertEquals(events.length, 4);
  for (const callback of timers) callback();
  assertEquals(events.slice(4), ["change", "change"]);
});
