// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

/**
 * Native-actor callback lifecycle coverage for the actor children that hand
 * replies back to page callbacks through callContentCallback.
 *
 * These cases load the packaged actors from resource://noraneko/actors and
 * give them a content sandbox, so they exercise the real exported wrappers
 * and receiveMessage handlers. They do not count as a browser launch.
 */

interface SandboxApi {
  Sandbox(principal: string, options: Record<string, unknown>): object;
  evalInSandbox(code: string, sandbox: object): unknown;
  nukeSandbox(sandbox: object): void;
}

interface ConsoleListener {
  observe(message: { errorMessage?: string; message?: string }): void;
}

type ActorInstance = {
  actorCreated(): void;
  receiveMessage(message: { name: string; data?: unknown }): unknown;
};

type ActorConstructor = new () => ActorInstance;

interface RouteCase {
  actorName: string;
  exported: string;
  /** JavaScript argument prefix (may be empty), always followed by the callback. */
  callArgs?: string;
  requestName: string;
  replyName: string;
  replyData?: unknown;
  /** Expected `ok:<json>` value, or `ok:undefined`. */
  expectedOutcome: string;
  prepare?: () => () => void;
}

function loadPackagedActor(name: string): ActorConstructor {
  const module = ChromeUtils.importESModule(
    `resource://noraneko/actors/${name}.sys.mjs`,
  ) as Record<string, ActorConstructor>;
  return module[name];
}

function openActorSandbox(name: string): {
  sandbox: Record<string, unknown>;
  eval(code: string): unknown;
  nuke(): void;
} {
  const cu = Cu as unknown as SandboxApi;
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

function captureConsoleMessages(): {
  messages: string[];
  stop: () => void;
} {
  const messages: string[] = [];
  const listener: ConsoleListener = {
    observe(message) {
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

function assertNoTeardownConsole(label: string, messages: string[]): void {
  const teardown = messages.filter((message) =>
    message.includes("Refusing to execute function from global") ||
    message.includes("NotSupportedError")
  );
  assertEquals(
    teardown.length,
    0,
    `${label} produced teardown console noise: ${teardown.join(" | ")}`,
  );
}

interface ActorFixture {
  actor: ActorInstance;
  page: ReturnType<typeof openActorSandbox>;
  sent: Array<{ name: string; data: unknown }>;
}

function createActorFixture(
  route: RouteCase,
  label: string,
): ActorFixture {
  const Child = loadPackagedActor(route.actorName);
  const actor = new Child();
  const page = openActorSandbox(label);
  const sent: Array<{ name: string; data: unknown }> = [];
  Object.defineProperty(actor, "contentWindow", {
    value: page.sandbox,
    configurable: true,
  });
  Object.defineProperty(actor, "sendAsyncMessage", {
    value: (name: string, data?: unknown) => {
      sent.push({ name, data });
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(actor, "sendQuery", {
    value: () => Promise.resolve(undefined),
    configurable: true,
    writable: true,
  });
  const cleanup = route.prepare?.();
  try {
    actor.actorCreated();
  } finally {
    cleanup?.();
  }
  return { actor, page, sent };
}

function replyPayloadFor(
  fixture: ActorFixture,
  route: RouteCase,
): unknown {
  const data = route.replyData;
  if (!data || typeof data !== "object") {
    return data;
  }
  // Clone structured payloads into the page compartment so the callback can
  // read them like a real reply, instead of a chrome-privileged wrapper.
  return Cu.cloneInto(data, fixture.page.sandbox as object);
}

function startRouteCall(fixture: ActorFixture, route: RouteCase): void {
  const args = route.callArgs ?? "";
  fixture.page.eval(`
    globalThis.calls = 0;
    globalThis.outcome = "pending";
    ${route.exported}(${args}(value) => {
      globalThis.calls++;
      globalThis.outcome = "ok:" +
        (value === undefined ? "undefined" : JSON.stringify(value));
    });
  `);
}

async function waitForSent(
  fixture: ActorFixture,
  route: RouteCase,
  label: string,
): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (fixture.sent.some((entry) => entry.name === route.requestName)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assertEquals(
    fixture.sent.some((entry) => entry.name === route.requestName),
    true,
    `${label} sends the expected request (${route.requestName})`,
  );
}

async function waitForOutcome(
  fixture: ActorFixture,
  expected: string,
  label: string,
): Promise<void> {
  let outcome = "pending";
  for (let i = 0; i < 100; i++) {
    outcome = String(fixture.page.eval("globalThis.outcome"));
    if (outcome !== "pending") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assertEquals(outcome, expected, `${label} delivers the expected payload`);
  assertEquals(
    String(fixture.page.eval("globalThis.calls")),
    "1",
    `${label} delivers exactly once`,
  );
}

async function runRouteLifecycle(route: RouteCase): Promise<void> {
  const label = `${route.actorName}.${route.exported}`;

  // 1. Live page: one delivery with the expected payload.
  const live = createActorFixture(route, `${label} live`);
  try {
    startRouteCall(live, route);
    await waitForSent(live, route, label);
    live.actor.receiveMessage({
      name: route.replyName,
      data: replyPayloadFor(live, route),
    });
    await waitForOutcome(live, route.expectedOutcome, label);
  } finally {
    live.page.nuke();
  }

  // 2. Reply pending while the page closes: no throw and no teardown noise.
  const closing = createActorFixture(route, `${label} closing`);
  const captured = captureConsoleMessages();
  try {
    startRouteCall(closing, route);
    await waitForSent(closing, route, label);
    const closingReply = replyPayloadFor(closing, route);
    closing.page.nuke();
    let thrown: unknown;
    try {
      closing.actor.receiveMessage({
        name: route.replyName,
        data: closingReply,
      });
    } catch (error) {
      thrown = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(
      thrown,
      undefined,
      `${label} does not throw when the reply outlives its page`,
    );
    assertNoTeardownConsole(label, captured.messages);
  } finally {
    captured.stop();
  }

  // 3. Reopening restores normal delivery.
  const reopened = createActorFixture(route, `${label} reopened`);
  try {
    startRouteCall(reopened, route);
    await waitForSent(reopened, route, label);
    reopened.actor.receiveMessage({
      name: route.replyName,
      data: replyPayloadFor(reopened, route),
    });
    await waitForOutcome(reopened, route.expectedOutcome, label);
  } finally {
    reopened.page.nuke();
  }
}

function enablePwaContainerExperiment(): () => void {
  const module = ChromeUtils.importESModule(
    "resource://noraneko/modules/pwa/PwaContainerExperiment.sys.mjs",
  ) as {
    PwaContainerExperiment: { isEnabled(): boolean };
  };
  const target = module.PwaContainerExperiment;
  const original = target.isEnabled;
  target.isEnabled = () => true;
  return () => {
    target.isEnabled = original;
  };
}

const routes: RouteCase[] = [
  {
    actorName: "NRPwaManagerChild",
    exported: "NRGetInstalledApps",
    requestName: "PwaManager:GetInstalledApps",
    replyName: "PwaManager:GetInstalledApps",
    replyData: { "app.one": { id: "app.one", name: "App One" } },
    expectedOutcome: `ok:${
      JSON.stringify({
        "app.one": { id: "app.one", name: "App One" },
      })
    }`,
  },
  {
    actorName: "NRPwaManagerChild",
    exported: "NRGetContainers",
    requestName: "PwaManager:GetContainers",
    replyName: "PwaManager:GetContainers",
    replyData: '[{"userContextId":1,"label":"Work"}]',
    expectedOutcome: `ok:${JSON.stringify('[{"userContextId":1,"label":"Work"}]')}`,
    prepare: enablePwaContainerExperiment,
  },
  {
    actorName: "NRRestartBrowserChild",
    exported: "NRRestartBrowser",
    requestName: "RestartBrowser:Restart",
    replyName: "RestartBrowser:Result",
    replyData: true,
    expectedOutcome: "ok:true",
  },
  {
    actorName: "NRSyncManagerChild",
    exported: "NRGetAccountInfo",
    requestName: "SyncManager:GetAccountInfo",
    replyName: "SyncManager:GetAccountInfo",
    replyData: "user@example.com",
    expectedOutcome: 'ok:"user@example.com"',
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRGetSearchEngines",
    requestName: "SearchEngine:getSearchEngines",
    replyName: "SearchEngine:searchEnginesResponse",
    replyData: '[{"id":"ddg"}]',
    expectedOutcome: `ok:${JSON.stringify('[{"id":"ddg"}]')}`,
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRGetDefaultEngine",
    requestName: "SearchEngine:getDefaultEngine",
    replyName: "SearchEngine:defaultEngineResponse",
    replyData: '{"id":"ddg"}',
    expectedOutcome: `ok:${JSON.stringify('{"id":"ddg"}')}`,
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRSetDefaultEngine",
    callArgs: '"ddg", ',
    requestName: "SearchEngine:setDefaultEngine",
    replyName: "SearchEngine:setDefaultEngineResponse",
    replyData: "ok",
    expectedOutcome: 'ok:"ok"',
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRGetDefaultPrivateEngine",
    requestName: "SearchEngine:getDefaultPrivateEngine",
    replyName: "SearchEngine:defaultPrivateEngineResponse",
    replyData: '{"id":"ddg"}',
    expectedOutcome: `ok:${JSON.stringify('{"id":"ddg"}')}`,
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRSetDefaultPrivateEngine",
    callArgs: '"ddg", ',
    requestName: "SearchEngine:setDefaultPrivateEngine",
    replyName: "SearchEngine:setDefaultPrivateEngineResponse",
    replyData: "ok",
    expectedOutcome: 'ok:"ok"',
  },
  {
    actorName: "NRSearchEngineChild",
    exported: "NRGetSuggestions",
    callArgs: '"query", "ddg", ',
    requestName: "SearchEngine:getSuggestions",
    replyName: "SearchEngine:getSuggestionsResponse",
    replyData: '["suggestion"]',
    expectedOutcome: `ok:${JSON.stringify('["suggestion"]')}`,
  },
  {
    actorName: "NRStartPageChild",
    exported: "NRGetCurrentTopSites",
    requestName: "NRStartPage:GetCurrentTopSites",
    replyName: "NRStartPage:GetCurrentTopSites",
    replyData: '[{"url":"https://example.com"}]',
    expectedOutcome: `ok:${JSON.stringify('[{"url":"https://example.com"}]')}`,
  },
  {
    actorName: "NRStartPageChild",
    exported: "NRGetFolderPathFromDialog",
    requestName: "NRStartPage:GetFolderPathFromDialog",
    replyName: "NRStartPage:GetFolderPathFromDialog",
    replyData: "/tmp/images",
    expectedOutcome: 'ok:"/tmp/images"',
  },
  {
    actorName: "NRStartPageChild",
    exported: "NRGetRandomImageFromFolder",
    callArgs: '"/tmp/images", ',
    requestName: "NRStartPage:GetRandomImageFromFolder",
    replyName: "NRStartPage:GetRandomImageFromFolder",
    replyData: "wallpaper.png",
    expectedOutcome: 'ok:"wallpaper.png"',
  },
  {
    actorName: "NRWelcomePageChild",
    exported: "NRGetLocaleInfo",
    requestName: "WelcomePage:getLocaleInfo",
    replyName: "WelcomePage:localeInfoResponse",
    replyData: '{"locale":"en-US"}',
    expectedOutcome: `ok:${JSON.stringify('{"locale":"en-US"}')}`,
  },
  {
    actorName: "NRWelcomePageChild",
    exported: "NRSetAppLocale",
    callArgs: '"fr", ',
    requestName: "WelcomePage:setAppLocale",
    replyName: "WelcomePage:setAppLocaleResponse",
    replyData: "ok",
    expectedOutcome: 'ok:"ok"',
  },
  {
    actorName: "NRWelcomePageChild",
    exported: "NRInstallLangPack",
    callArgs: '"fr", ',
    requestName: "WelcomePage:installLangPack",
    replyName: "WelcomePage:installLangPackResponse",
    replyData: "ok",
    expectedOutcome: 'ok:"ok"',
  },
  {
    actorName: "NRWelcomePageChild",
    exported: "NRGetNativeNames",
    callArgs: '["fr"], ',
    requestName: "WelcomePage:getNativeNames",
    replyName: "WelcomePage:getNativeNamesResponse",
    replyData: '{"fr":"Français"}',
    expectedOutcome: `ok:${JSON.stringify('{"fr":"Français"}')}`,
  },
  {
    actorName: "NRWelcomePageChild",
    exported: "NRSetDefaultBrowser",
    requestName: "WelcomePage:setDefaultBrowser",
    replyName: "WelcomePage:setDefaultBrowserResponse",
    replyData: "default-set",
    expectedOutcome: 'ok:"default-set"',
  },
  {
    actorName: "NRTabManagerChild",
    exported: "NRAddTab",
    callArgs: '"https://example.com", {}, ',
    requestName: "Tabs:AddTab",
    replyName: "Tabs:AddTab",
    replyData: undefined,
    expectedOutcome: "ok:undefined",
  },
];

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = routes.map((route) => ({
    name: `${route.actorName}.${route.exported} callback lifecycle`,
    fn: () => runRouteLifecycle(route),
  }));
  await runTests("NativeActorCallbackLifecycle.test.mts", tests);
}
