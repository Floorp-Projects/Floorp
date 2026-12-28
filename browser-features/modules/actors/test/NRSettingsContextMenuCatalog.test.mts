// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import {
  CONTEXT_MENU_SCHEMA_VERSION,
  type ContextMenuCatalogReporter,
  type ContextMenuCatalogSnapshot,
} from "../../../chrome/common/context-menu/types.ts";
import { NRSettingsChild } from "../NRSettingsChild.sys.mts";
import { NRSettingsParent } from "../NRSettingsParent.sys.mts";
import { isSecondaryContextMenuDocumentUri } from "../NRContextMenuChild.sys.mts";

interface CatalogServiceModule {
  ContextMenuCatalogService: ContextMenuCatalogReporter & {
    registerRefresh(ownerId: string, refresh: () => void): void;
    getSnapshot(): ContextMenuCatalogSnapshot;
    getRevision(): number;
  };
}

const OWNER_ID = "settings-catalog-actor-test";
const SURFACE_KEY = "test.settings.catalog";
const BOOL_CAS_PREF = "floorp.test.context-menu.settings-cas.bool";
const STRING_CAS_PREF = "floorp.test.context-menu.settings-cas.string";

function makeSnapshot(): ContextMenuCatalogSnapshot {
  return {
    schemaVersion: CONTEXT_MENU_SCHEMA_VERSION,
    revision: 7,
    locale: "en-US",
    surfaces: [{
      key: SURFACE_KEY,
      label: "Settings catalog test",
      profiles: [{
        key: "default",
        label: "Default",
        containers: [{
          key: "root",
          label: "Root",
          complete: true,
          items: [],
        }],
      }],
    }],
  };
}

function getCatalogService(): CatalogServiceModule[
  "ContextMenuCatalogService"
] {
  const module = ChromeUtils.importESModule(
    "resource://noraneko/modules/context-menu/ContextMenuCatalogService.sys.mjs",
  ) as CatalogServiceModule;
  return module.ContextMenuCatalogService;
}

function getSurfaceLabel(
  snapshot: ContextMenuCatalogSnapshot,
): string | undefined {
  return snapshot.surfaces.find((surface) => surface.key === SURFACE_KEY)
    ?.label;
}

/**
 * NRSettingsChild reaches the page through `this.contentWindow`; the native
 * JSWindowActorChild getter has no window slotted on a prototype-only object,
 * so give the synthetic actor its own live/stale window value explicitly.
 */
function setSyntheticContentWindow(
  child: NRSettingsChild,
  contentWindow: unknown,
): void {
  Object.defineProperty(child, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
}

async function testParentActorCatalogQuery(): Promise<void> {
  const service = getCatalogService();
  let refreshCount = 0;
  service.registerRefresh(OWNER_ID, () => {
    refreshCount++;
    service.report(OWNER_ID, makeSnapshot());
  });
  try {
    const parent = Object.create(
      NRSettingsParent.prototype,
    ) as NRSettingsParent;
    const result = await parent.receiveMessage({
      name: "getContextMenuCatalog",
    }) as ContextMenuCatalogSnapshot;
    assertEquals(
      getSurfaceLabel(result),
      "Settings catalog test",
      "the parent actor returns the process-wide catalog",
    );
    assertEquals(
      refreshCount,
      1,
      "opening settings actively collects menus before returning the catalog",
    );
  } finally {
    service.removeOwner(OWNER_ID);
  }
}

async function testChildActorCatalogQuery(): Promise<void> {
  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  let queryName = "";
  Object.defineProperty(child, "sendQuery", {
    value: (name: string): Promise<ContextMenuCatalogSnapshot> => {
      queryName = name;
      return Promise.resolve(makeSnapshot());
    },
  });

  const result = await child.NRSGetContextMenuCatalog();
  assertEquals(
    queryName,
    "getContextMenuCatalog",
    "the child actor uses the catalog query name",
  );
  assertEquals(
    getSurfaceLabel(result),
    "Settings catalog test",
    "the child actor preserves the structured-clone response",
  );
}

async function testCatalogRevisionQueryRoutes(): Promise<void> {
  const service = getCatalogService();
  const parent = Object.create(NRSettingsParent.prototype) as NRSettingsParent;
  assertEquals(
    await parent.receiveMessage({ name: "getContextMenuCatalogRevision" }),
    service.getRevision(),
    "the parent returns the lightweight service revision",
  );

  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  let queryName = "";
  Object.defineProperty(child, "sendQuery", {
    value: (name: string): Promise<number> => {
      queryName = name;
      return Promise.resolve(42);
    },
  });
  assertEquals(
    await child.NRSGetContextMenuCatalogRevision(),
    42,
    "the child preserves the numeric revision response",
  );
  assertEquals(
    queryName,
    "getContextMenuCatalogRevision",
    "the child uses the lightweight revision query name",
  );
}

async function testChildActorCatalogFailureRejects(): Promise<void> {
  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  Object.defineProperty(child, "sendQuery", {
    value: (): Promise<never> => Promise.reject(new Error("catalog offline")),
  });

  let error: unknown;
  try {
    await child.NRSGetContextMenuCatalog();
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof Error, "transport failures must reject the Hub RPC");
  assertEquals(
    error.message,
    "catalog offline",
    "the original catalog transport error is preserved",
  );
}

async function testLegacyPreferenceReadFailureRemainsFailSoft(): Promise<
  void
> {
  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  Object.defineProperty(child, "sendQuery", {
    value: (): Promise<never> => Promise.reject(new Error("read offline")),
  });

  const originalConsoleError = console.error;
  let loggedError: unknown;
  console.error = (_message?: unknown, error?: unknown) => {
    loggedError = error;
  };
  try {
    const result = await child.NRSPrefGet({
      prefName: STRING_CAS_PREF,
      prefType: "string",
    });
    assertEquals(
      result,
      null,
      "the legacy read bridge preserves its nullable compatibility contract",
    );
    assert(
      loggedError instanceof Error && loggedError.message === "read offline",
      "the swallowed transport failure is still logged for diagnostics",
    );
  } finally {
    console.error = originalConsoleError;
  }
}

async function testLegacyPreferenceWriteFailureRemainsFailSoft(): Promise<
  void
> {
  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  Object.defineProperty(child, "sendQuery", {
    value: (): Promise<never> => Promise.reject(new Error("write offline")),
  });

  const originalConsoleError = console.error;
  let loggedError: unknown;
  console.error = (_message?: unknown, error?: unknown) => {
    loggedError = error;
  };
  try {
    const result = await child.NRSPrefSet({
      prefName: STRING_CAS_PREF,
      prefValue: "next-value",
      prefType: "string",
    });
    assertEquals(
      result,
      null,
      "the legacy write bridge preserves its non-rejecting compatibility contract",
    );
    assert(
      loggedError instanceof Error && loggedError.message === "write offline",
      "the swallowed transport failure is still logged for diagnostics",
    );
  } finally {
    console.error = originalConsoleError;
  }
}

async function testParentActorCompareAndSetIsAtomic(): Promise<void> {
  const parent = Object.create(NRSettingsParent.prototype) as NRSettingsParent;
  Services.prefs.clearUserPref(BOOL_CAS_PREF);
  Services.prefs.clearUserPref(STRING_CAS_PREF);
  try {
    const createdBool = await parent.receiveMessage({
      name: "compareAndSetBoolPref",
      data: { name: BOOL_CAS_PREF, expectedValue: null, prefValue: true },
    }) as { updated: boolean; currentValue: boolean | null };
    assert(
      createdBool.updated && createdBool.currentValue === true,
      "an absent boolean pref is created when the expected value is null",
    );

    const staleBool = await parent.receiveMessage({
      name: "compareAndSetBoolPref",
      data: { name: BOOL_CAS_PREF, expectedValue: null, prefValue: false },
    }) as { updated: boolean; currentValue: boolean | null };
    assert(
      !staleBool.updated && staleBool.currentValue === true,
      "a stale boolean comparison is rejected with the current value",
    );
    assertEquals(
      Services.prefs.getBoolPref(BOOL_CAS_PREF),
      true,
      "a rejected boolean comparison cannot overwrite the winner",
    );

    const createdString = await parent.receiveMessage({
      name: "compareAndSetStringPref",
      data: {
        name: STRING_CAS_PREF,
        expectedValue: null,
        prefValue: "first",
      },
    }) as { updated: boolean; currentValue: string | null };
    assert(
      createdString.updated && createdString.currentValue === "first",
      "an absent string pref is created when the expected value is null",
    );

    const staleString = await parent.receiveMessage({
      name: "compareAndSetStringPref",
      data: {
        name: STRING_CAS_PREF,
        expectedValue: "stale",
        prefValue: "second",
      },
    }) as { updated: boolean; currentValue: string | null };
    assert(
      !staleString.updated && staleString.currentValue === "first",
      "a stale string comparison is rejected with the current value",
    );
    assertEquals(
      Services.prefs.getStringPref(STRING_CAS_PREF),
      "first",
      "a rejected string comparison cannot overwrite the winner",
    );

    Services.prefs.clearUserPref(STRING_CAS_PREF);
    Services.prefs.setIntPref(STRING_CAS_PREF, 42);
    const wrongTypeString = await parent.receiveMessage({
      name: "compareAndSetStringPref",
      data: {
        name: STRING_CAS_PREF,
        expectedValue: null,
        prefValue: "replacement",
      },
    }) as {
      updated: boolean;
      currentValue: string | null;
      typeMismatch?: boolean;
    };
    assert(
      !wrongTypeString.updated && wrongTypeString.typeMismatch === true,
      "an existing pref of another type never matches the absent token",
    );
    assertEquals(
      Services.prefs.getIntPref(STRING_CAS_PREF),
      42,
      "a wrong-type preference is not overwritten by compare-and-set",
    );
  } finally {
    Services.prefs.clearUserPref(BOOL_CAS_PREF);
    Services.prefs.clearUserPref(STRING_CAS_PREF);
  }
}

async function testParentActorPreferenceReadsReportType(): Promise<void> {
  const parent = Object.create(NRSettingsParent.prototype) as NRSettingsParent;
  Services.prefs.clearUserPref(BOOL_CAS_PREF);
  Services.prefs.clearUserPref(STRING_CAS_PREF);
  try {
    const missingBool = await parent.receiveMessage({
      name: "getBoolPrefState",
      data: { name: BOOL_CAS_PREF },
    }) as { value: boolean | null; typeMismatch: boolean };
    assertEquals(
      JSON.stringify(missingBool),
      JSON.stringify({ value: null, typeMismatch: false }),
      "an absent boolean preference is distinct from a wrong-type value",
    );

    Services.prefs.setBoolPref(BOOL_CAS_PREF, false);
    const boolValue = await parent.receiveMessage({
      name: "getBoolPrefState",
      data: { name: BOOL_CAS_PREF },
    }) as { value: boolean | null; typeMismatch: boolean };
    assertEquals(
      JSON.stringify(boolValue),
      JSON.stringify({ value: false, typeMismatch: false }),
      "a boolean preference read includes its value",
    );

    Services.prefs.setIntPref(STRING_CAS_PREF, 42);
    const wrongTypeString = await parent.receiveMessage({
      name: "getStringPrefState",
      data: { name: STRING_CAS_PREF },
    }) as { value: string | null; typeMismatch: boolean };
    assertEquals(
      JSON.stringify(wrongTypeString),
      JSON.stringify({ value: null, typeMismatch: true }),
      "a wrong-type string preference is reported without reading through it",
    );
  } finally {
    Services.prefs.clearUserPref(BOOL_CAS_PREF);
    Services.prefs.clearUserPref(STRING_CAS_PREF);
  }
}

async function testChildActorCompareAndSetQueryRouting(): Promise<void> {
  const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  setSyntheticContentWindow(child, { closed: false });
  const queries: Array<{ name: string; data: unknown }> = [];
  Object.defineProperty(child, "sendQuery", {
    value: (name: string, data: unknown): Promise<unknown> => {
      queries.push({ name, data });
      return Promise.resolve(
        name === "compareAndSetBoolPref"
          ? { updated: true, currentValue: true }
          : { updated: false, currentValue: "server-value" },
      );
    },
  });

  const responses: string[] = [];
  child.NRSettingsRegisterReceiveCallback((data) => responses.push(data));
  child.NRSettingsSend(JSON.stringify({
    t: "q",
    i: "bool-request",
    m: "compareAndSetBoolPref",
    a: [BOOL_CAS_PREF, null, true],
  }));
  child.NRSettingsSend(JSON.stringify({
    t: "q",
    i: "string-request",
    m: "compareAndSetStringPref",
    a: [STRING_CAS_PREF, "client-value", "next-value"],
  }));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assertEquals(
    queries.map((query) => query.name).join(","),
    "compareAndSetBoolPref,compareAndSetStringPref",
    "the child routes both compare-and-set calls to their parent query names",
  );
  assertEquals(
    JSON.stringify(queries[0]?.data),
    JSON.stringify({
      name: BOOL_CAS_PREF,
      expectedValue: null,
      prefValue: true,
    }),
    "the child preserves the boolean comparison payload",
  );
  assertEquals(
    JSON.stringify(queries[1]?.data),
    JSON.stringify({
      name: STRING_CAS_PREF,
      expectedValue: "client-value",
      prefValue: "next-value",
    }),
    "the child preserves the string comparison payload",
  );

  const parsedResponses = new Map(
    responses.map((response) => {
      const parsed = JSON.parse(response) as {
        t: string;
        i: string;
        r: unknown;
      };
      return [parsed.i, parsed] as const;
    }),
  );
  assertEquals(
    parsedResponses.size,
    2,
    "the child returns exactly one response for each compare-and-set request",
  );
  assertEquals(
    JSON.stringify(parsedResponses.get("bool-request")),
    JSON.stringify({
      t: "s",
      i: "bool-request",
      r: { updated: true, currentValue: true },
    }),
    "the child returns the boolean compare-and-set result through birpc",
  );
  assertEquals(
    JSON.stringify(parsedResponses.get("string-request")),
    JSON.stringify({
      t: "s",
      i: "string-request",
      r: { updated: false, currentValue: "server-value" },
    }),
    "the child returns the string compare-and-set result through birpc",
  );
}

function testChildActorSettingsSendSkipsUnavailableWindow(): void {
  // Pending birpc replies can outlive their page. With no live content window
  // the send must become a no-op instead of calling into a dead global.
  // Observe sendToPage directly: a reply id with no pending request would
  // leave the receive callback untouched even when the guard is absent, so
  // responses.length cannot prove the availability guard ran.
  const cases: Array<{ label: string; value: unknown }> = [
    { label: "null", value: null },
    { label: "undefined", value: undefined },
    { label: "closed", value: { closed: true } },
  ];
  for (const { label, value } of cases) {
    const child = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
    setSyntheticContentWindow(child, value);
    child.NRSettingsRegisterReceiveCallback(() => {});
    let deliveries = 0;
    child.sendToPage = () => {
      deliveries++;
    };
    child.NRSettingsSend(JSON.stringify({ t: "s", i: "gone", r: null }));
    assertEquals(
      deliveries,
      0,
      `a send is dropped when contentWindow is ${label}`,
    );
  }

  // Live-window control: the same packet reaches sendToPage, proving the
  // spy path works and the guard above is why the dead windows stay at zero.
  const live = Object.create(NRSettingsChild.prototype) as NRSettingsChild;
  setSyntheticContentWindow(live, { closed: false });
  live.NRSettingsRegisterReceiveCallback(() => {});
  let liveDeliveries = 0;
  live.sendToPage = () => {
    liveDeliveries++;
  };
  live.NRSettingsSend(JSON.stringify({ t: "s", i: "gone", r: null }));
  assertEquals(
    liveDeliveries,
    1,
    "a live content window receives the send",
  );
}

async function testProductionDirectCatalogRoute(): Promise<void> {
  const service = getCatalogService();
  service.report(OWNER_ID, makeSnapshot());
  try {
    const { rpc } = await import(
      "../../../pages-settings/src/lib/rpc/rpc.ts"
    );
    const result = await rpc.getContextMenuCatalog();
    assertEquals(
      getSurfaceLabel(result),
      "Settings catalog test",
      "the production direct-service route reads the same catalog singleton",
    );
    assertEquals(
      await rpc.getContextMenuCatalogRevision(),
      service.getRevision(),
      "the production direct route exposes the lightweight revision",
    );
  } finally {
    service.removeOwner(OWNER_ID);
  }
}

function testSecondaryChromeDocumentRouting(): void {
  for (
    const uri of [
      "chrome://browser/content/places/places.xhtml",
      "chrome://browser/content/places/bookmarksSidebar.xhtml?view=bookmarks",
      "chrome://browser/content/places/historySidebar.xhtml#history",
      "chrome://browser/content/webext-panels.xhtml",
    ]
  ) {
    assert(
      isSecondaryContextMenuDocumentUri(uri),
      `${uri} should start the secondary context-menu controller`,
    );
  }
  assert(
    !isSecondaryContextMenuDocumentUri(
      "chrome://browser/content/browser.xhtml",
    ),
    "browser.xhtml keeps using the Nora component controller",
  );
  assert(
    !isSecondaryContextMenuDocumentUri("https://example.com/places.xhtml"),
    "web content can never opt in to the privileged controller",
  );
}

interface SettingsSandboxApi {
  Sandbox(principal: string, options: Record<string, unknown>): object;
  evalInSandbox(code: string, sandbox: object): unknown;
  nukeSandbox(sandbox: object): void;
}

type PackagedSettingsChild = {
  actorCreated(): void;
  sendToPage: ((data: string) => void) | null;
  NRSettingsSend(data: string): void;
  NRSettingsRegisterReceiveCallback(callback: (data: string) => void): void;
};

type PackagedSettingsChildConstructor = new () => PackagedSettingsChild;

function loadPackagedSettingsChild(): PackagedSettingsChildConstructor {
  const module = ChromeUtils.importESModule(
    "resource://noraneko/actors/NRSettingsChild.sys.mjs",
  ) as { NRSettingsChild: PackagedSettingsChildConstructor };
  return module.NRSettingsChild;
}

function openSettingsSandbox(name: string): {
  sandbox: Record<string, unknown>;
  eval(code: string): unknown;
  nuke(): void;
} {
  const cu = Cu as unknown as SettingsSandboxApi;
  const sandbox = cu.Sandbox("https://example.com", {
    wantXrays: true,
    sandboxName: `QA ${name}`,
  }) as Record<string, unknown>;
  cu.evalInSandbox(
    `globalThis.location = { port: "", hostname: "example.com", href: "about:hub" };`,
    sandbox,
  );
  return {
    sandbox,
    eval: (code: string) => cu.evalInSandbox(code, sandbox),
    nuke: () => cu.nukeSandbox(sandbox),
  };
}

function attachSettingsActor(
  actor: object,
  contentWindow: unknown,
  sendQuery: (name: string, data?: unknown) => Promise<unknown>,
): void {
  Object.defineProperty(actor, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
  Object.defineProperty(actor, "document", {
    value: { location: { port: "", href: "about:hub" } },
    configurable: true,
  });
  Object.defineProperty(actor, "sendQuery", {
    value: sendQuery,
    configurable: true,
    writable: true,
  });
}

async function waitForSettingsReply(
  evalInSandbox: (code: string) => unknown,
  message: string,
): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const reply = String(evalInSandbox("globalThis.replies[0] ?? ''"));
    if (reply !== "") return reply;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(false, message);
  return "";
}

function captureSettingsTeardownErrors(): {
  messages: string[];
  stop: () => void;
} {
  const messages: string[] = [];
  const listener = {
    observe(message: { errorMessage?: string; message?: string }) {
      messages.push(message.errorMessage ?? message.message ?? String(message));
    },
  };
  Services.console.registerListener(listener as unknown as nsIConsoleListener);
  return {
    messages,
    stop: () =>
      Services.console.unregisterListener(
        listener as unknown as nsIConsoleListener,
      ),
  };
}

async function testPackagedSettingsChildLiveCatalogReply(): Promise<void> {
  const Child = loadPackagedSettingsChild();
  const actor = new Child();
  const page = openSettingsSandbox("NRSettings live query");
  const queries: string[] = [];
  attachSettingsActor(actor, page.sandbox, (name) => {
    queries.push(name);
    return Promise.resolve(makeSnapshot());
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.replies = [];
      NRSettingsRegisterReceiveCallback((data) => {
        globalThis.replies.push(data);
      });
      NRSettingsSend(JSON.stringify({
        t: "q",
        i: "catalog-live",
        m: "getContextMenuCatalog",
        a: [],
      }));
    `);
    const rawReply = await waitForSettingsReply(
      page.eval,
      "live Settings query returns one reply",
    );
    const parsed = JSON.parse(rawReply) as {
      t: string;
      i: string;
      r: ContextMenuCatalogSnapshot;
    };
    assertEquals(
      queries.join(","),
      "getContextMenuCatalog",
      "parent route used",
    );
    assertEquals(parsed.i, "catalog-live", "response carries the request id");
    assertEquals(
      getSurfaceLabel(parsed.r),
      "Settings catalog test",
      "response carries the parent catalog value",
    );
    assertEquals(
      String(page.eval("globalThis.replies.length")),
      "1",
      "the live page receives exactly one response",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedSettingsChildPendingReplyAfterClose(): Promise<
  void
> {
  const Child = loadPackagedSettingsChild();
  const actor = new Child();
  const page = openSettingsSandbox("NRSettings pending query");
  let resolveQuery: (value: unknown) => void = () => {};
  let queryStarted = false;
  attachSettingsActor(actor, page.sandbox, () => {
    queryStarted = true;
    return new Promise((resolve) => {
      resolveQuery = resolve;
    });
  });
  const captured = captureSettingsTeardownErrors();
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.deliveryCount = 0;
      NRSettingsRegisterReceiveCallback((_data) => {
        globalThis.deliveryCount++;
      });
      NRSettingsSend(JSON.stringify({
        t: "q",
        i: "catalog-pending",
        m: "getContextMenuCatalog",
        a: [],
      }));
    `);
    for (let i = 0; i < 100 && !queryStarted; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(queryStarted, "the delayed Settings query reached the parent");

    // The page navigates away or closes before the parent completes.
    page.nuke();
    resolveQuery(makeSnapshot());
    await new Promise((resolve) => setTimeout(resolve, 80));
    const teardown = captured.messages.filter((message) =>
      message.includes("Refusing to execute function from global") ||
      message.includes("NotSupportedError")
    );
    assertEquals(
      teardown.length,
      0,
      `pending Settings reply must not log teardown errors: ${
        teardown.join(" | ")
      }`,
    );
  } finally {
    captured.stop();
  }

  // Reopening Settings starts a fresh actor/page pair that receives exactly
  // one response with the correct request id and value.
  const reopened = new Child();
  const reopenedPage = openSettingsSandbox("NRSettings reopened query");
  attachSettingsActor(reopened, reopenedPage.sandbox, (name) => {
    assertEquals(
      name,
      "getContextMenuCatalog",
      "reopened page uses catalog route",
    );
    return Promise.resolve(makeSnapshot());
  });
  try {
    reopened.actorCreated();
    reopenedPage.eval(`
      globalThis.replies = [];
      NRSettingsRegisterReceiveCallback((data) => {
        globalThis.replies.push(data);
      });
      NRSettingsSend(JSON.stringify({
        t: "q",
        i: "catalog-reopened",
        m: "getContextMenuCatalog",
        a: [],
      }));
    `);
    const rawReply = await waitForSettingsReply(
      reopenedPage.eval,
      "reopened Settings page receives its response",
    );
    const parsed = JSON.parse(rawReply) as {
      i: string;
      r: ContextMenuCatalogSnapshot;
    };
    assertEquals(
      parsed.i,
      "catalog-reopened",
      "reopened page receives its own request id",
    );
    assertEquals(
      getSurfaceLabel(parsed.r),
      "Settings catalog test",
      "reopened page receives the catalog value",
    );
    assertEquals(
      String(reopenedPage.eval("globalThis.replies.length")),
      "1",
      "reopened page receives exactly one response",
    );
  } finally {
    reopenedPage.nuke();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    { name: "parent actor catalog query", fn: testParentActorCatalogQuery },
    { name: "child actor catalog query", fn: testChildActorCatalogQuery },
    {
      name: "catalog revision query routes",
      fn: testCatalogRevisionQueryRoutes,
    },
    {
      name: "child actor catalog failure rejects",
      fn: testChildActorCatalogFailureRejects,
    },
    {
      name: "legacy preference read failure remains fail-soft",
      fn: testLegacyPreferenceReadFailureRemainsFailSoft,
    },
    {
      name: "legacy preference write failure remains fail-soft",
      fn: testLegacyPreferenceWriteFailureRemainsFailSoft,
    },
    {
      name: "parent actor compare-and-set is atomic",
      fn: testParentActorCompareAndSetIsAtomic,
    },
    {
      name: "parent actor preference reads report type",
      fn: testParentActorPreferenceReadsReportType,
    },
    {
      name: "child actor compare-and-set query routing",
      fn: testChildActorCompareAndSetQueryRouting,
    },
    {
      name: "child actor settings send skips unavailable window",
      fn: testChildActorSettingsSendSkipsUnavailableWindow,
    },
    {
      name: "packaged Settings child live catalog reply",
      fn: testPackagedSettingsChildLiveCatalogReply,
    },
    {
      name: "packaged Settings child pending reply after page close",
      fn: testPackagedSettingsChildPendingReplyAfterClose,
    },
    {
      name: "production direct catalog route",
      fn: testProductionDirectCatalogRoute,
    },
    {
      name: "secondary chrome document routing",
      fn: testSecondaryChromeDocumentRouting,
    },
  ];
  await runTests("NRSettingsContextMenuCatalog.test.mts", tests);
}
