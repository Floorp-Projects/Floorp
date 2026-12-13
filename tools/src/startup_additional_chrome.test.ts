// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { deferAdditionalChrome } from "../../bridge/startup/src/additional_chrome.ts";

function fixture() {
  const events = new EventTarget();
  const active = new Set<string>();
  const document = {
    readyState: "interactive",
    documentURI: "chrome://browser/content/browser.xhtml",
  };
  const win = {
    closed: false,
    document,
    gBrowserInit: { delayedStartupFinished: false },
    addEventListener(name: string, fn: EventListener) {
      events.addEventListener(name, fn);
      active.add(name);
    },
    removeEventListener(name: string, fn: EventListener) {
      events.removeEventListener(name, fn);
      active.delete(name);
    },
  };
  const sibling = {
    closed: false,
    gBrowserInit: { delayedStartupFinished: true },
  };
  let count = 0;
  const defer = () =>
    deferAdditionalChrome(win, () => [win, sibling], () => count++);
  const fire = (event: string) => events.dispatchEvent(new Event(event));
  return { win, sibling, active, document, fire, defer, count: () => count };
}

Deno.test("the initial window, an already loaded window and embedded panels keep immediate bootstrap", () => {
  for (const kind of ["first", "closed", "complete", "panel", "early"]) {
    const { win, sibling, defer, active, document, count } = fixture();
    if (kind === "first") sibling.gBrowserInit.delayedStartupFinished = false;
    if (kind === "closed") sibling.closed = true;
    if (kind === "complete") document.readyState = "complete";
    if (kind === "panel") document.documentURI += "?floorpWebPanelId=42";
    if (kind === "early") win.document.documentURI = "about:blank";
    assert(!defer(), kind);
    assertEquals(active.size, 0);
    assertEquals(count(), 0);
  }
});

Deno.test("a later window waits for its own real load event, detaches and starts just once", () => {
  const { defer, count, fire, document, active } = fixture();
  assert(defer());
  assertEquals(count(), 0);
  fire("DOMContentLoaded");
  assertEquals(count(), 0);
  document.readyState = "complete";
  fire("load");
  fire("load");
  assertEquals(count(), 1);
  assertEquals(active.size, 0);
});

Deno.test("closed and replaced additional windows cannot start late", () => {
  for (const kind of ["unload", "closed", "replaced"]) {
    const { win, defer, count, fire, active, document } = fixture();
    assert(defer());
    if (kind === "unload") fire("unload");
    if (kind === "closed") win.closed = true;
    if (kind === "replaced") win.document = { ...document };
    document.readyState = "complete";
    fire("load");
    assertEquals(count(), 0, kind);
    assertEquals(active.size, 0);
  }
});

Deno.test("an unavailable sibling list cannot block ordinary startup", () => {
  const { win, active } = fixture();
  const unavailable = {
    [Symbol.iterator](): never {
      throw new Error("window mediator unavailable");
    },
  };
  assert(!deferAdditionalChrome(win, () => unavailable, () => {}));
  assertEquals(active.size, 0);
});

Deno.test("a late window with native startup still pending keeps optional imports off the Core path", async () => {
  for (const stage of ["interactive", "complete"]) {
    const { win, document, active, defer, count, fire } = fixture();
    document.readyState = stage;
    const startup = Promise.withResolvers<void>();
    Object.assign(win, { delayedStartupPromise: startup.promise });
    assert(defer(), stage);
    document.readyState = "complete";
    fire("load");
    fire("load");
    assertEquals(count(), 0, stage);
    win.gBrowserInit.delayedStartupFinished = true;
    startup.resolve();
    await startup.promise;
    assertEquals(count(), 1, stage);
    assertEquals(active.size, 0, stage);
  }
});

Deno.test("only the same live document may resume from native startup", async () => {
  for (const reason of ["unload", "closed", "replaced", "rejected"]) {
    const { win, document, active, defer, count, fire } = fixture();
    const startup = Promise.withResolvers<void>();
    Object.assign(win, { delayedStartupPromise: startup.promise });
    assert(defer());
    document.readyState = "complete";
    fire("load");
    if (reason === "unload") fire("unload");
    if (reason === "closed") win.closed = true;
    if (reason === "replaced") win.document = { ...document };
    if (reason === "rejected") {
      startup.reject(new Error("window startup failed"));
    } else startup.resolve();
    await startup.promise.catch(() => {});
    assertEquals(count(), 0, reason);
    assertEquals(active.size, 0, reason);
  }
});
