// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { basename, dirname } from "@std/path";
import { FINDBAR_PLACEMENT_DEFINITION } from "../../browser-features/packages/findbar-placement/catalog.ts";

Deno.test("Findbar test storage follows one document and uninterrupted runtime permission", async () => {
  using cleanup = new DisposableStack();
  const mock = (name: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    cleanup.defer(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  let active = false;
  let badPath = false;
  let missing = false;
  class File {
    constructor(public path = "/profile") {}
    clone() {
      return new File(this.path);
    }
    append(name: string) {
      this.path += "/" + name;
    }
    isSymlink() {
      return false;
    }
    isDirectory() {
      return !this.isFile();
    }
    isFile() {
      return this.path.endsWith(".json");
    }
    exists() {
      return active && !(missing && this.isFile());
    }
  }
  const root = "/profile/floorp-hotfix-m0-tests/feature-" + crypto.randomUUID();
  const document = () => ({
    documentElement: { getAttribute: () => "navigator:browser" },
  });
  const watching = new Set<() => void>();
  let mode = "test";
  function deny() {
    mode = "release";
    for (const watch of watching) watch();
    mode = "test";
  }
  mock("Services", {
    dirsvc: { get: () => new File() },
    uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
    prefs: {
      getStringPref: () => mode,
      addObserver: (_name: string, fn: () => void) => watching.add(fn),
      removeObserver: (_name: string, fn: () => void) => watching.delete(fn),
    },
  });
  mock("Components", { interfaces: {} });
  mock("PathUtils", {
    filename: (path: string) => {
      if (badPath) throw new Error("path unavailable");
      return basename(path);
    },
    parent: dirname,
  });
  let opening = () => {};
  mock("ChromeUtils", {
    importESModule: () => ({
      PrivateBrowsingUtils: { isWindowPrivate: () => false },
      FINDBAR_PLACEMENT_DEFINITION,
      FEATURE_HOST_TEST_BUILD: true,
      createFeatureHostForTests: async () => {
        await Promise.resolve();
        opening();
        active = true;
        return {
          root,
          host: {
            generationForTests: 1,
            recoveryStatus: "active",
            diagnostics: {
              selectedDigest: FINDBAR_PLACEMENT_DEFINITION.fixtures.v1.digest,
            },
          },
          cleanup: () => {
            active = false;
            return Promise.resolve({ errors: [], timedOut: false });
          },
        };
      },
    }),
  });

  const { openFindbarDataExperiment: open } = await import(
    new URL(
      "../../browser-features/modules/modules/feature-host/test/FindbarDataExperiment.ts",
      import.meta.url,
    ).href
  );
  const listeners = new Map<string, (event: { target: unknown }) => void>();
  const win = {
    document: document(),
    location: { href: "chrome://browser/content/browser.xhtml" },
    toolbar: { visible: true },
    addEventListener: (
      name: string,
      handler: (event: { target: unknown }) => void,
    ) => listeners.set(name, handler),
    removeEventListener: (name: string, handler: unknown) => {
      if (listeners.get(name) === handler) listeners.delete(name);
    },
  };
  const detached = () => {
    assertEquals(watching.size, 0);
    assertEquals(listeners.size, 0);
  };

  for (
    const fault of [
      "open",
      "mode",
      "document",
      "unload",
      "pagehide",
      "close",
      "failure",
      "write",
      "path",
    ]
  ) {
    badPath = fault === "path";
    missing = fault === "write";
    opening = () => {
      if (fault === "open") deny();
      if (fault === "failure") throw new Error("activation failed");
    };
    if (fault === "open" || fault === "failure" || badPath) {
      await assertRejects(
        () => open(win, true),
        Error,
        badPath
          ? "path unavailable"
          : fault === "open"
          ? "SCOPE_DENIED"
          : "activation failed",
      );
      assertEquals(active, false);
      detached();
      continue;
    }
    const session = await open(win, true);
    listeners.get("pagehide")?.({ target: document() });
    const connection = session.connect();
    if (fault === "write") {
      const started = Promise.withResolvers<void>();
      const flush = Promise.withResolvers<void>();
      let writes = 0;
      mock("IOUtils", {
        writeUTF8: () => {
          writes++;
          started.resolve();
          return flush.promise;
        },
      });
      const pending = connection.compareAndSet(null, 1, false);
      await started.promise;
      deny();
      flush.resolve();
      await assertRejects(() => pending, Error, "WRITE_OUTCOME_UNKNOWN");
      assertEquals(writes, 1);
      detached();
    } else if (fault !== "close") {
      const started = Promise.withResolvers<void>();
      const bytes = Promise.withResolvers<Uint8Array>();
      mock("IOUtils", {
        read: () => {
          started.resolve();
          return bytes.promise;
        },
      });
      const pending = connection.read();
      await started.promise;
      if (fault === "mode") deny();
      if (fault === "document") win.document = document();
      if (fault === "unload" || fault === "pagehide") {
        listeners.get(fault)?.({ target: win.document });
      }
      bytes.resolve(new Uint8Array());
      await assertRejects(() => pending, Error, "SCOPE_DENIED");
      assertThrows(() => session.connect(), Error, "SCOPE_DENIED");
      detached();
    }
    await session.close();
    assertEquals(active, false);
    detached();
  }
});
