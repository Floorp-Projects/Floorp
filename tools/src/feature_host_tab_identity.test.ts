// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";

async function fixture(build = "test") {
  const source = await Deno.readTextFile(
    new URL(
      "../../browser-features/modules/modules/feature-host/TabSessionIdentity.sys.mts",
      import.meta.url,
    ),
  );
  const mod = await import(
    "data:application/typescript," +
      encodeURIComponent(
        source.replaceAll("import.meta.env.MODE", JSON.stringify(build)),
      )
  );
  const nonce = crypto.randomUUID();
  const profile = {
    leafName: "profile",
    parent: { leafName: "feature-tabs-" + nonce },
  };
  const keys = ["Services", "Components", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const mock = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { configurable: true, value });
  let mode = "test";
  mock("Components", { interfaces: {} });
  mock("Services", {
    dirsvc: { get: () => profile },
    prefs: { getStringPref: () => mode },
    uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
  });
  const win = (isPrivate = false) => ({
    isPrivate,
    closed: false,
    gBrowserInit: { delayedStartupFinished: true },
    gBrowser: { tabs: [] as unknown[] },
  });
  const key: string = mod.TAB_SESSION_IDENTITY_TEST_KEY;
  const tab = (owner: ReturnType<typeof win>, raw?: string) => {
    const t = {
      ownerGlobal: owner,
      ownerDocument: { defaultView: owner },
      isConnected: true,
      closing: false,
      readFails: false,
      writeFails: false,
      values: raw === undefined ? {} : { [key]: raw },
    };
    owner.gBrowser.tabs.push(t);
    return t;
  };
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  let onRead: ((item: ReturnType<typeof tab>) => void) | undefined;
  const read = (t: ReturnType<typeof tab>) => {
    reads.push(t);
    onRead?.(t);
    if (t.readFails) throw new Error("unreadable");
    return t.values;
  };
  mock("ChromeUtils", {
    importESModule: () => ({
      PrivateBrowsingUtils: {
        isWindowPrivate: (w: ReturnType<typeof win>) => w.isPrivate,
      },
      SessionStore: {
        getInternalObjectState: read,
        getCustomTabValue: (t: ReturnType<typeof tab>, k: string) =>
          read(t)[k] ?? "",
        setCustomTabValue: (
          t: ReturnType<typeof tab>,
          k: string,
          value: string,
        ) => {
          if (t.writeFails) throw new Error("unwritable");
          writes.push(t);
          t.values[k] = value;
        },
      },
    }),
  });
  return {
    create: () => mod.createTabSessionIdentityForTests(nonce),
    intercept: (fn: typeof onRead) => onRead = fn,
    mode: (s: string) => mode = s,
    close() {
      for (const [key, descriptor] of keys) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
    win,
    tab,
    key,
    profile,
    reads,
    writes,
  };
}

for (
  const reason of [
    "closed",
    "closing",
    "private",
    "disconnected",
    "mode",
  ] as const
) {
  Deno.test(
    "a " + reason +
      " transition during the final read prevents tab ID writes and lookups",
    async () => {
      const f = await fixture();
      try {
        const { reconcile, lookup } = f.create();
        const win = f.win();
        const tab = f.tab(win);
        const set = (active: boolean) => {
          if (reason === "closed") win.closed = !active;
          if (reason === "closing") tab.closing = !active;
          if (reason === "private") win.isPrivate = !active;
          if (reason === "disconnected") tab.isConnected = active;
          if (reason === "mode") f.mode(active ? "test" : "production");
        };
        let count = 0;
        f.intercept((t) => {
          if (t === tab && ++count === 2) set(false);
        });
        reconcile([win]);
        assertEquals(count, 2);
        assertEquals(f.writes, []);
        assertEquals(tab.values[f.key], undefined);
        f.intercept(undefined);
        set(true);
        reconcile([win]);
        const original = lookup(tab);
        assert(original);
        count = 0;
        f.intercept((t) => {
          if (t === tab && ++count === 2) set(false);
        });
        assertEquals(lookup(tab), null);
        assertEquals(count, 2);
        f.intercept(undefined);
        set(true);
        assertEquals(lookup(tab), original);
        assertEquals(f.writes.length, 1);
      } finally {
        f.close();
      }
    },
  );
}

Deno.test("a revoked identity lookup never reaches a second SessionStore read", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const win = f.win();
    const tab = f.tab(win);
    reconcile([win]);
    const original = lookup(tab);
    assert(original);
    const reads = f.reads.length;
    f.mode("production");
    assertEquals(lookup(tab), null);
    assertEquals(f.reads.length, reads);
    f.mode("test");
    f.intercept(() => win.isPrivate = true);
    assertEquals(lookup(tab), null);
    assertEquals(f.reads.length, reads + 1);
    f.intercept(undefined);
    win.isPrivate = false;
    assertEquals(lookup(tab), original);
    assertEquals(f.writes.length, 1);
  } finally {
    f.close();
  }
});

Deno.test("tab IDs require a QA build, test startup and an owned profile", async () => {
  for (const build of ["production", "stage", "test"]) {
    const f = await fixture(build);
    try {
      if (build === "test") f.mode("dev");
      assertThrows(f.create);
      f.mode("test");
      f.profile.parent.leafName = "real-profile";
      assertThrows(f.create);
      assertEquals(f.writes.length, 0);
    } finally {
      f.close();
    }
  }
});

Deno.test("restored conflicts follow window and tab order while live duplicates keep the source ID", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const a = f.win(), b = f.win();
    const id = crypto.randomUUID();
    const raw = "v1:" + id;
    const same = f.tab(a, raw), first = f.tab(b, raw), next = f.tab(b, raw);
    assertEquals(lookup(first), null);
    reconcile([b, a]);
    assertEquals(lookup(first), id);
    assertEquals(new Set([same, first, next].map(lookup)).size, 3);
    assertEquals(f.writes.length, 2);
    const duplicate = f.tab(a, raw);
    reconcile([a, b]);
    assertEquals(lookup(first), id);
    assert(lookup(duplicate) && lookup(duplicate) !== id);
    reconcile([a, b]);
    assertEquals(f.writes.length, 3);
    first.isConnected = false;
    assertEquals(lookup(first), null);
    const restored = f.tab(a, raw);
    reconcile([a, b]);
    assertEquals(lookup(restored), id);
    assertEquals(f.writes.length, 3);
  } finally {
    f.close();
  }
});

Deno.test("private, malformed and unavailable records get no identity or replacement data", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const normal = f.win(), privateWin = f.win(true);
    const privateTab = f.tab(privateWin);
    const untouched = ["v2:future", "v1:broken", ""].map((raw) =>
      f.tab(normal, raw)
    );
    const unreadable = f.tab(normal),
      failed = f.tab(normal),
      good = f.tab(normal);
    unreadable.readFails = true;
    failed.writeFails = true;
    reconcile([normal, privateWin]);
    assert(lookup(good));
    for (const t of [...untouched, unreadable, failed, privateTab]) {
      assertEquals(lookup(t), null);
    }
    assert(!f.reads.includes(privateTab));
    assertEquals(untouched.map((t) => t.values[f.key]), [
      "v2:future",
      "v1:broken",
      "",
    ]);
    assert(f.writes.length === 1 && f.writes[0] === good);
    good.values[f.key] = "v2:replacement";
    assertEquals(lookup(good), null);
    reconcile([normal, privateWin]);
    assertEquals(good.values[f.key], "v2:replacement");
    assertEquals(f.writes.length, 1);
  } finally {
    f.close();
  }
});

Deno.test("an explicit duplicate cannot claim a closed source's ID before undo", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const win = f.win();
    const source = f.tab(win);
    reconcile([win]);
    const raw = source.values[f.key];
    const copy = f.tab(win, raw);
    source.isConnected = false;
    reconcile([win], [copy]);
    const copiedId = lookup(copy);
    assert(copiedId && "v1:" + copiedId !== raw);
    const restored = f.tab(win, raw);
    reconcile([win]);
    assertEquals(lookup(copy), copiedId);
    assertEquals("v1:" + lookup(restored), raw);
  } finally {
    f.close();
  }
});

Deno.test("an interrupted copy rekey keeps the original ID reserved for undo", async () => {
  for (const failure of ["readFails", "writeFails"] as const) {
    const f = await fixture();
    try {
      const { reconcile, lookup } = f.create();
      const win = f.win();
      const source = f.tab(win);
      reconcile([win]);
      const original = lookup(source);
      const copy = f.tab(win, source.values[f.key]);
      source.isConnected = false;
      copy[failure] = true;
      reconcile([win], [copy]);
      assertEquals(lookup(copy), null);
      assertEquals(copy.values[f.key], "v1:" + original);
      copy[failure] = false;
      // A later reconciliation has no duplicate notification to replay.
      reconcile([win]);
      const remapped = lookup(copy);
      assert(
        remapped && remapped !== original,
        "retry must assign the copy a new ID",
      );
      const reopened = f.tab(win, source.values[f.key]);
      reconcile([win]);
      assertEquals(lookup(reopened), original);
      assertEquals(lookup(copy), remapped);
      assertEquals(f.writes.length, 2);
    } finally {
      f.close();
    }
  }
});

Deno.test("a temporarily unreadable owner does not lose its ID to an earlier window", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const a = f.win(), b = f.win();
    const source = f.tab(b);
    reconcile([a, b]);
    const id = lookup(source);
    const copy = f.tab(a, source.values[f.key]);
    source.readFails = true;
    reconcile([a, b]);
    assertEquals(lookup(source), null);
    assert(lookup(copy) && lookup(copy) !== id);
    source.readFails = false;
    reconcile([a, b]);
    assertEquals(lookup(source), id);
    assertEquals(f.writes.filter((t) => t === source).length, 1);
  } finally {
    f.close();
  }
});

Deno.test("a failed rekey retry never overwrites a later independent repair", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const win = f.win();
    const source = f.tab(win);
    reconcile([win]);
    const copy = f.tab(win, source.values[f.key]);
    copy.writeFails = true;
    reconcile([win], [copy]);
    const repair = crypto.randomUUID();
    copy.values[f.key] = "v1:" + repair;
    copy.writeFails = false;
    reconcile([win]);
    assertEquals(lookup(copy), repair);
    assertEquals(f.writes.length, 1);
  } finally {
    f.close();
  }
});
