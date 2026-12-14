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
      noHistory: false,
      hasAttribute(name: string) {
        return name === "floorp-disablehistory" && this.noHistory;
      },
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
    "no-history",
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
          if (reason === "no-history") tab.noHistory = !active;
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

Deno.test("no-history tabs never participate in SessionStore identity reads or writes", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const win = f.win();
    const original = f.tab(win);
    const blank = f.tab(win);
    blank.noHistory = true;
    reconcile([win]);
    const id = lookup(original);
    assert(id);
    assertEquals(lookup(blank), null);
    assert(!f.reads.includes(blank) && !f.writes.includes(blank));
    const copy = f.tab(win, original.values[f.key]);
    copy.noHistory = true;
    const ordinary = f.tab(win);
    original.noHistory = true;
    f.reads.length = 0;
    reconcile([win], [copy]);
    assert(lookup(ordinary));
    assertEquals(lookup(copy), null);
    assertEquals(lookup(original), null);
    assert(f.reads.every((tab) => tab === ordinary));
    assertEquals(f.writes, [original, ordinary]);
    assertEquals(copy.values[f.key], "v1:" + id);
  } finally {
    f.close();
  }
});

for (const failure of ["unknown", "privacy", "enumeration"]) {
  Deno.test(
    "an incomplete " + failure + " scan preserves live tab ID owners",
    async () => {
      const f = await fixture();
      try {
        const { reconcile, lookup } = f.create();
        const a = f.win(), b = f.win();
        const unaffected = f.tab(a);
        const source = f.tab(b);
        reconcile([a, b]);
        const stable = lookup(unaffected);
        const id = lookup(source);
        assert(stable && id);
        const copy = f.tab(a, source.values[f.key]);
        const before = f.writes.length;
        f.reads.length = 0;
        let unavailable = true;
        let enumerated = false;
        const browser = b.gBrowser;
        Object.defineProperties(b, {
          isPrivate: {
            get() {
              if (unavailable && failure === "privacy") {
                throw new Error("closed");
              }
              if (unavailable && failure === "unknown") return undefined;
              return false;
            },
          },
          gBrowser: {
            get() {
              enumerated = true;
              if (unavailable && failure === "enumeration") {
                throw new Error("closed");
              }
              return browser;
            },
          },
        });
        reconcile([a, b]);
        assertEquals(enumerated, failure === "enumeration");
        if (failure !== "enumeration") assertEquals(lookup(source), null);
        assert(!f.reads.includes(source));
        assertEquals(lookup(unaffected), stable);
        assertEquals(lookup(copy), null);
        assertEquals(f.writes.length, before);
        unavailable = false;
        assertEquals(lookup(source), id);
        reconcile([a, b]);
        assertEquals(lookup(source), id);
        assert(lookup(copy) && lookup(copy) !== id);
        assertEquals(f.writes.length, before + 1);
      } finally {
        f.close();
      }
    },
  );
}

Deno.test("an incomplete earlier window cannot consume another window's one-shot copy notification", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const a = f.win(), b = f.win();
    const source = f.tab(b);
    reconcile([a, b]);
    const id = lookup(source);
    const raw = source.values[f.key];
    const copy = f.tab(b, raw);
    source.isConnected = false;
    Object.defineProperty(a, "isPrivate", { value: undefined });
    reconcile([a, b], [copy]);
    assertEquals(lookup(copy), null);
    reconcile([b]);
    assert(lookup(copy) && lookup(copy) !== id);
    const reopened = f.tab(b, raw);
    reconcile([b]);
    assertEquals(lookup(reopened), id);
  } finally {
    f.close();
  }
});

Deno.test("a nested restore during a copy's history check cannot schedule a second rekey", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const win = f.win();
    const source = f.tab(win);
    reconcile([win]);
    const copy = f.tab(win, source.values[f.key]);
    const original = copy.hasAttribute;
    copy.hasAttribute = function (name) {
      this.hasAttribute = original;
      reconcile([win], [copy]);
      return original.call(this, name);
    };
    reconcile([win], [copy]);
    const id = lookup(copy);
    assert(id && id !== lookup(source));
    reconcile([win]);
    assertEquals(lookup(copy), id);
    assertEquals(f.writes.length, 2);
  } finally {
    f.close();
  }
});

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

for (const phase of ["owner scan", "before rekey", "read-back"]) {
  Deno.test("a nested restore supersedes the old " + phase, async () => {
    const f = await fixture();
    try {
      const { reconcile, lookup } = f.create();
      const a = f.win(), b = f.win(), added = f.win();
      const id = crypto.randomUUID();
      const raw = "v1:" + id;
      const duplicate = f.tab(a, raw);
      const source = f.tab(b, raw);
      const extra = f.tab(added);
      // A completed, more recent restoration owns the ordering decision.
      // Never rekey its winner or publish an older list on return.
      let reads = 0;
      let nested = false;
      let copyId: string | null = null;
      const trigger = phase === "owner scan"
        ? 1
        : phase === "before rekey"
        ? 3
        : 5;
      f.intercept((tab) => {
        if (tab !== source || ++reads !== trigger) return;
        f.intercept(undefined);
        nested = true;
        reconcile([b, a, added]);
        copyId = lookup(duplicate);
      });
      reconcile([a, b]);
      assert(nested, "the nested restore ran");
      assert(lookup(extra), "a newly restored tab must stay visible to lookup");
      assertEquals(lookup(duplicate), copyId);
      if (phase === "read-back") {
        // The earlier write already completed. Neither ID should be rewritten.
        assertEquals(copyId, id);
        assert(lookup(source) && lookup(source) !== id);
      } else {
        assert(copyId && copyId !== id);
        assertEquals(lookup(source), id);
        assertEquals(source.values[f.key], raw);
        assertEquals(f.writes.includes(source), false);
      }
      assertEquals(f.writes.length, 2);
      reconcile([a, b, added]);
      assertEquals(f.writes.length, 2);
    } finally {
      f.close();
    }
  });
}

Deno.test("a duplicate notification survives reentry before scanning the copy's window", async () => {
  const f = await fixture();
  try {
    const { reconcile, lookup } = f.create();
    const a = f.win(), b = f.win();
    const first = f.tab(a);
    const source = f.tab(b);
    reconcile([a, b]);
    const id = lookup(source);
    const copy = f.tab(b, source.values[f.key]);
    source.isConnected = false;
    f.intercept((tab) => {
      if (tab !== first) return;
      f.intercept(undefined);
      reconcile([a, b]);
    });
    reconcile([a, b], [copy]);
    const copyId = lookup(copy);
    assert(copyId && copyId !== id, "the source ID is reserved for undo");
    const undone = f.tab(b, source.values[f.key]);
    reconcile([a, b]);
    assertEquals(lookup(undone), id);
    assertEquals(lookup(copy), copyId);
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

for (
  const action of [
    "restore",
    "abort",
    "new document",
    "disable",
    "no history",
    "private",
    "unmarked",
  ]
) {
  Deno.test("native copy tracking fences " + action, async () => {
    const f = await fixture();
    const controller = new AbortController();
    try {
      const events = new Map<string, EventListener>();
      const win = Object.assign(f.win(), {
        document: {},
        addEventListener(
          name: string,
          fn: EventListener,
          options: AddEventListenerOptions,
        ) {
          assert(!events.has(name));
          events.set(name, fn);
          options.signal?.addEventListener("abort", () => events.delete(name));
        },
      });
      const { reconcile, lookup, watchCopies } = f.create();
      const src = f.tab(win);
      reconcile([win]);
      const old = lookup(src);
      assert(old);
      watchCopies(win, () => [win], controller.signal);
      const copy = f.tab(win);
      const emit = (name: string) =>
        events.get(name)?.({
          target: copy,
          detail: { floorpSessionDuplicate: action !== "unmarked" },
        } as unknown as Event);
      emit("TabOpen");
      src.isConnected = false;
      if (action === "restore") {
        reconcile([win]);
        assertEquals(lookup(copy), null);
        assertEquals(f.writes.length, 1, "wait for actual SessionStore data");
      }
      copy.values[f.key] = src.values[f.key];
      if (action === "abort") controller.abort();
      if (action === "new document") win.document = {};
      if (action === "disable") f.mode("dev");
      if (action === "no history") copy.noHistory = true;
      if (action === "private") win.isPrivate = true;
      emit("SSTabRestoring");
      emit("SSTabRestoring");
      if (action === "restore") {
        const id = lookup(copy);
        assert(id && id !== old);
        assertEquals(f.writes.length, 2);
      } else {
        assertEquals(copy.values[f.key], "v1:" + old);
        assertEquals(lookup(copy), null);
        assertEquals(f.writes.length, 1);
      }
      controller.abort();
      assertEquals(events.size, 0);
    } finally {
      controller.abort();
      f.close();
    }
  });
}
