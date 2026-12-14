// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects } from "@std/assert";

// Gecko globals are type checked in the chrome project. The tools runner
// supplies only the bindings this import actually uses.
const modulePath = new URL(
  "../../browser-features/chrome/common/workspaces/data/migrate/migration.ts",
  import.meta.url,
);
const { migrateWorkspacesData }: {
  migrateWorkspacesData(
    canStart: () => boolean,
    hasData?: () => boolean,
  ): Promise<void>;
} = await import(modulePath.href);

// Exercise the import callback itself, using only synthetic profile data.
const ids = [crypto.randomUUID(), crypto.randomUUID()];
const payload = JSON.stringify({
  windows: {
    one: Object.fromEntries(ids.map((id, i) => [id, {
      id,
      name: "Legacy " + i,
      icon: null,
      defaultWorkspace: i === 0,
      tabs: [],
    }])),
  },
});
type Fault =
  | "private"
  | "unknown"
  | "window"
  | "tab"
  | "fetch"
  | "read"
  | "json"
  | "save"
  | "none"
  | "encoding"
  | "short"
  | "incompatible"
  | "changed"
  | "unmatched"
  | "peer"
  | "late-peer"
  | "log"
  | "unicode";
function fixture(fault: Fault) {
  const counts = { writes: 0, saves: 0, removes: 0 };
  let value: string | undefined;
  const fail = (): never => {
    throw new Error("legacy read failed");
  };
  const raw = fault === "unicode"
    ? String.fromCharCode(
      ...new TextEncoder().encode(payload.replace("Legacy 0", "仕事 📝")),
    )
    : fault === "incompatible"
    ? payload.replace(
      '"name":"Legacy 0"',
      '"name":"Legacy 0","userContextId":-1',
    )
    : fault === "encoding"
    ? payload.replace("L", "\xff")
    : fault === "json"
    ? "{"
    : fault === "log"
    ? JSON.stringify({
      windows: {
        one: {
          ...JSON.parse(payload).windows.one,
          preferences: { selectedWorkspaceId: ids[1] },
          "qa-record-key": { name: "qa-name", tabs: ["https://qa.invalid/"] },
          invalid: { id: "qa-identifier" },
        },
      },
    })
    : payload;
  let removed = false;
  const source = {
    append() {},
    exists: () => !removed,
    fileSize: raw.length + Number(fault === "short"),
    lastModifiedTime: 1,
    remove() {
      counts.removes++;
      if (fault === "log") throw new Error("qa-profile-path");
    },
  };
  let reads = 0;
  const windows = ids.map((id, index) => ({
    get gBrowser() {
      if (index === 1 && (fault === "private" || fault === "unknown")) {
        reads++;
      }
      if (index === 1 && fault === "window") fail();
      return {
        tabs: [{
          getAttribute: () =>
            fault === "unmatched"
              ? ""
              : index === 1 && fault === "tab"
              ? fail()
              : id,
        }],
      };
    },
  }));
  const NetUtil = {
    asyncFetch(
      _options: unknown,
      callback: (input: unknown, status: number) => void,
    ) {
      queueMicrotask(() => {
        if (fault === "changed") source.lastModifiedTime++;
        if (fault === "peer" || fault === "late-peer") {
          removed = true;
          value = "peer";
        }
        callback(
          { available: () => raw.length },
          fault === "fetch" || fault === "late-peer" ? 1 : 0,
        );
      });
    },
    readInputStreamToString: () => fault === "read" ? fail() : raw,
  };
  const globals = {
    Services: {
      dirsvc: { get: () => source },
      wm: { getEnumerator: () => windows },
      io: { newFileURI: () => "test" },
      prefs: {
        PREF_INVALID: 0,
        getPrefType: () => value === undefined ? 0 : 32,
        getStringPref: () => value,
        setStringPref(_key: string, bytes: string) {
          value = bytes;
          counts.writes++;
        },
        savePrefFile() {
          counts.saves++;
          if (fault === "save") fail();
        },
      },
    },
    Ci: {},
    ChromeUtils: {
      importESModule: () => ({
        NetUtil,
        PrivateBrowsingUtils: {
          isWindowPrivate(win: unknown) {
            if (win === windows[1] && fault === "unknown") fail();
            return win === windows[1] && fault === "private";
          },
        },
        SessionStore: { promiseInitialized: Promise.resolve() },
      }),
    },
    Components: {
      isSuccessCode: (status: number) => status === 0,
      classes: {
        "@mozilla.org/intl/scriptableunicodeconverter": {
          createInstance: () => ({
            ConvertToUnicode: (s: string) =>
              fault === "encoding" || fault === "unicode" ? fail() : s,
            Finish: () => "",
          }),
        },
      },
    },
  };
  const previous = Object.keys(globals).map((k) =>
    [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const
  );
  Object.assign(globalThis, globals);
  return {
    counts,
    read: () => value,
    scopeReads: () => reads,
    [Symbol.dispose]() {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

for (
  const fault of [
    "private",
    "unknown",
    "window",
    "tab",
    "fetch",
    "read",
    "json",
    "save",
    "encoding",
    "short",
    "incompatible",
    "changed",
  ] as const
) {
  Deno.test(
    "PF11 import preserves the source after a failed " + fault,
    async () => {
      using state = fixture(fault);
      await assertRejects(
        () => migrateWorkspacesData(() => true),
        Error,
        "Workspaces migration unavailable",
      );
      assertEquals(state.scopeReads(), 0);
      const persisted = Number(fault === "save");
      assertEquals(state.counts, {
        writes: persisted,
        saves: persisted,
        removes: 0,
      });
      if (persisted) assertEquals(JSON.parse(state.read()!).order, ids);
      else assertEquals(state.read(), undefined);
    },
  );
}
for (const fault of ["peer", "late-peer"] as const) {
  Deno.test("PF11 accepts a verified peer import during " + fault, async () => {
    using state = fixture(fault);
    await migrateWorkspacesData(() => true, () => state.read() === "peer");
    assertEquals(state.read(), "peer");
    assertEquals(state.counts, { writes: 0, saves: 0, removes: 0 });
  });
}
Deno.test("PF11 cannot use an unobserved peer import as first run", async () => {
  using state = fixture("peer");
  await assertRejects(
    () => migrateWorkspacesData(() => true, () => false),
    Error,
    "Workspaces migration unavailable",
  );
  assertEquals(state.counts, { writes: 0, saves: 0, removes: 0 });
});
Deno.test("PF11 peer readiness cannot outlive the observing window", async () => {
  using state = fixture("peer");
  let current = true;
  await assertRejects(
    () =>
      migrateWorkspacesData(() => current, () => {
        current = false;
        return true;
      }),
    Error,
    "Workspaces migration unavailable",
  );
  assertEquals(current, false);
  assertEquals(state.counts, { writes: 0, saves: 0, removes: 0 });
});
Deno.test("PF11 with no matching tabs leaves the source and first-run decision intact", async () => {
  using state = fixture("unmatched");
  await migrateWorkspacesData(() => true);
  assertEquals(state.read(), undefined);
  assertEquals(state.counts, { writes: 0, saves: 0, removes: 0 });
});
Deno.test("PF11 import reads both windows before saving and retiring its source", async () => {
  using state = fixture("none");
  await migrateWorkspacesData(() => true);
  assertEquals(state.counts, { writes: 1, saves: 1, removes: 1 });
  const data = JSON.parse(state.read()!);
  assertEquals(data.defaultID, ids[0]);
  assertEquals(data.order, ids);
});

Deno.test("PF11 names survive without the legacy unicode converter", async () => {
  using state = fixture("unicode");
  await migrateWorkspacesData(() => true);
  assertEquals(JSON.parse(state.read()!).data[0][1].name, "仕事 📝");
  assertEquals(state.counts, { writes: 1, saves: 1, removes: 1 });
});

Deno.test("PF11 migration logs the stage without workspace records or I/O details", async () => {
  using state = fixture("log");
  const lines: string[] = [];
  const record = (...args: unknown[]) =>
    lines.push(
      args.map((v) => v instanceof Error ? v.message : JSON.stringify(v)).join(
        " ",
      ),
    );
  const previous = {
    debug: console.debug,
    warn: console.warn,
    error: console.error,
  };
  try {
    Object.assign(console, { debug: record, warn: record, error: record });
    await migrateWorkspacesData(() => true);
  } finally {
    Object.assign(console, previous);
  }
  const report = lines.join("\n");
  assertEquals(state.counts, { writes: 1, saves: 1, removes: 1 });
  assertEquals(report.includes("Workspaces migration: store updated"), true);
  assertEquals(report.includes("failed to remove old Workspaces.json"), true);
  const markers = [
    ...ids,
    "qa-record-key",
    "qa-name",
    "qa.invalid",
    "qa-identifier",
    "qa-profile-path",
  ];
  assertEquals(markers.filter((marker) => report.includes(marker)), []);
});
