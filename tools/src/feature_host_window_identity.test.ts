// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertNotEquals } from "@std/assert";

function browserDocument() {
  return { documentElement: { getAttribute: () => "navigator:browser" } };
}

async function fixture(cleanup: DisposableStack) {
  const replace = (name: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    cleanup.defer(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  const win = {
    location: { href: "chrome://browser/content/browser.xhtml" },
    closed: false,
    document: browserDocument(),
    toolbar: { visible: true },
    privateMode: (): unknown => false,
  };
  replace("Services", { uuid: { generateUUID: () => crypto.randomUUID() } });
  replace("ChromeUtils", {
    importESModule: () => ({
      PrivateBrowsingUtils: {
        isWindowPrivate: (window: typeof win) => window.privateMode(),
      },
    }),
  });
  const path = new URL(
    "../../browser-features/modules/modules/feature-host/WindowIdentity.sys.mts",
    import.meta.url,
  );
  const {
    isCandidateFeatureWindow: candidate,
    isEligibleFeatureWindow: eligible,
    getFeatureWindowIdentity: id,
  } = await import(path.href);
  return { win, candidate, eligible, id };
}

Deno.test("admission IDs follow the browser document, shared between module loads", async () => {
  using cleanup = new DisposableStack();
  const { win, id } = await fixture(cleanup);
  const again = await import(
    new URL(
      "../../browser-features/modules/modules/feature-host/WindowIdentity.sys.mts#second",
      import.meta.url,
    ).href
  );
  const original = id(win);
  assertEquals(again.getFeatureWindowIdentity(win), original);
  win.document = browserDocument();
  const replacement = again.getFeatureWindowIdentity(win);
  assertNotEquals(replacement, original);
  assertEquals(id(win), replacement);
});

Deno.test("only confirmed normal windows qualify for admission or publication", async () => {
  using cleanup = new DisposableStack();
  const { win, candidate, eligible } = await fixture(cleanup);
  for (const answer of [true, null, undefined, 0, ""]) {
    win.privateMode = () => answer;
    assertEquals(candidate(win), false);
    assertEquals(eligible(win), false);
  }
  win.privateMode = () => {
    throw new Error("no docshell");
  };
  assertEquals(candidate(win), false);
  assertEquals(eligible(win), false);
  win.privateMode = () => false;
  assert(eligible(win));
  win.toolbar.visible = false;
  assert(candidate(win));
  assertEquals(eligible(win), false);
});

Deno.test("closing or replaced documents cannot finish a previous admission check", async () => {
  using cleanup = new DisposableStack();
  const { win, candidate, eligible } = await fixture(cleanup);
  win.privateMode = () => {
    win.document = browserDocument();
    return false;
  };
  assertEquals(candidate(win), false);
  assertEquals(eligible(win), false);
  win.privateMode = () => false;
  Object.defineProperty(win.toolbar, "visible", {
    get() {
      win.document = browserDocument();
      return true;
    },
  });
  assertEquals(eligible(win), false);
  Object.defineProperty(win, "document", {
    get() {
      throw new Error("discarded");
    },
  });
  assertEquals(candidate(win), false);
  assertEquals(eligible(win), false);
});
