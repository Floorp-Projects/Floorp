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
      return this.path.endsWith(".json") || this.path.endsWith(".tmp");
    }
    exists() {
      return active && !(missing && this.path.endsWith(".json"));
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

  // Simulate another save between the initial comparison and publication.
  // These writes are deliberately outside the connection's serial queue.
  const record = (revision: string, value: boolean) =>
    JSON.stringify({ schemaVersion: 1, revision, value });
  const first = crypto.randomUUID();
  for (
    const [prior, incoming, reason] of [
      [null, record(first, true), "VERSION_CONFLICT"],
      [first, null, "VERSION_CONFLICT"],
      [first, record(crypto.randomUUID(), false), "VERSION_CONFLICT"],
      [first, record(first, false), "VERSION_CONFLICT"],
      [first, "{", "CORRUPT_DATA"],
      [first, '{"schemaVersion":3}', "INCOMPATIBLE_SCHEMA"],
    ] as const
  ) {
    const session = await open(win, true);
    const path = session.dataPathForTests;
    let contents = prior && record(prior, true);
    missing = contents === null;
    let published = 0;
    let attempts = 0;
    mock("IOUtils", {
      read: () => Promise.resolve(new TextEncoder().encode(contents!)),
      writeUTF8: (destination: string, bytes: string) => {
        attempts++;
        contents = incoming;
        missing = incoming === null;
        if (destination === path) {
          published++;
          contents = bytes;
        }
        return Promise.resolve();
      },
      move: () => {
        published++;
        return Promise.resolve();
      },
      remove: () => Promise.resolve(),
    });
    try {
      await assertRejects(
        () => session.connect().compareAndSet(prior, 1, false),
        Error,
        reason,
      );
      assertEquals(attempts, 1);
      assertEquals(published, 0);
      assertEquals(contents, incoming);
    } finally {
      await session.close();
    }
    detached();
  }

  for (
    const fault of [
      "open",
      "mode",
      "document",
      "unload",
      "pagehide",
      "close",
      "failure",
      "stage",
      "write",
      "move-failed",
      "late-create",
      "path",
    ]
  ) {
    badPath = fault === "path";
    missing = ["write", "stage", "move-failed", "late-create"].includes(fault);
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
    if (missing) {
      const started = Promise.withResolvers<void>();
      const flush = Promise.withResolvers<void>();
      let writes = 0;
      let moves = 0;
      mock("IOUtils", {
        writeUTF8: (path: string, _bytes: string, options: unknown) => {
          assertEquals(path.endsWith(".tmp"), true);
          assertEquals(options, { mode: "create", flush: true });
          writes++;
          if (fault !== "stage") return Promise.resolve();
          started.resolve();
          return flush.promise;
        },
        move: (_from: string, to: string, options: unknown) => {
          assertEquals(to, session.dataPathForTests);
          assertEquals(options, { noOverwrite: true });
          moves++;
          started.resolve();
          return flush.promise;
        },
        remove: () => Promise.resolve(),
      });
      const pending = connection.compareAndSet(null, 1, false);
      await started.promise;
      if (fault === "late-create") missing = false;
      else deny();
      if (fault === "late-create" || fault === "move-failed") {
        flush.reject(new Error("move refused"));
      } else flush.resolve();
      if (fault === "write" || fault === "move-failed") {
        await assertRejects(() => pending, Error, "WRITE_OUTCOME_UNKNOWN");
        assertEquals(moves, 1);
      } else if (fault === "late-create") {
        await assertRejects(() => pending, Error, "VERSION_CONFLICT");
        assertEquals(moves, 1);
        deny();
      } else {
        await assertRejects(() => pending, Error, "SCOPE_DENIED");
        assertEquals(moves, 0);
      }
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
