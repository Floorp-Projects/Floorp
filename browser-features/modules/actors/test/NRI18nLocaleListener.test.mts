// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { NRI18nChild } from "../NRI18nChild.sys.mts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

/** Sandbox helpers use the chrome Cu surface not present in the TS globals. */
interface SandboxApi {
  Sandbox(principal: string, options: Record<string, unknown>): object;
  evalInSandbox(code: string, sandbox: object): unknown;
  nukeSandbox(sandbox: object): void;
}

type PackagedActor = {
  _localeListeners?: Set<unknown>;
  actorCreated(): void;
  receiveMessage(message: { name: string; data?: unknown }): void;
};

type PackagedActorConstructor = new () => PackagedActor;

interface ConsoleListener {
  observe(message: { errorMessage?: string; message?: string }): void;
}

function loadPackagedActor(
  actorName: string,
): PackagedActorConstructor {
  const module = ChromeUtils.importESModule(
    `resource://noraneko/actors/${actorName}.sys.mjs`,
  ) as Record<string, PackagedActorConstructor>;
  return module[actorName];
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

function attachActorWindow(
  actor: object,
  contentWindow: unknown,
  overrides: Record<string, unknown>,
): void {
  Object.defineProperty(actor, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
  for (const [name, value] of Object.entries(overrides)) {
    Object.defineProperty(actor, name, {
      value,
      configurable: true,
      writable: true,
    });
  }
}

async function waitForSandboxOutcome(
  evalInSandbox: (code: string) => unknown,
  expression: string,
  settled: (value: string) => boolean,
  message: string,
): Promise<string> {
  let value = "";
  for (let i = 0; i < 100; i++) {
    value = String(evalInSandbox(`globalThis.${expression}`));
    if (settled(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(settled(value), `${message}: ${value}`);
  return value;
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

function assertNoTeardownErrors(messages: string[], label: string): void {
  const teardown = messages.filter((message) =>
    message.includes("Refusing to execute function from global") ||
    message.includes("NotSupportedError")
  );
  assertEquals(
    teardown.length,
    0,
    `${label} must not report teardown NotSupportedError: ${
      teardown.join(" | ")
    }`,
  );
}

async function testPackagedActorReadOnlyRequestSettlesOnce(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n read-only");
  const queries: string[] = [];
  attachActorWindow(actor, page.sandbox, {
    sendQuery: (name: string) => {
      queries.push(name);
      return Promise.resolve("fr-FR");
    },
    sendAsyncMessage: () => {},
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.outcome = "pending";
      globalThis.settlements = 0;
      NRI18n.getPrimaryBrowserLocaleMapped().then(
        (value) => {
          globalThis.settlements++;
          globalThis.outcome = "ok:" + value;
        },
        (error) => {
          globalThis.settlements++;
          globalThis.outcome = "rejected:" + error;
        },
      );
    `);
    const outcome = await waitForSandboxOutcome(
      page.eval,
      "outcome",
      (value) => value !== "pending",
      "exported read-only request settles",
    );
    assertEquals(outcome, "ok:fr-FR", "the exported promise resolves once");
    assertEquals(
      queries.join(","),
      "I18n:GetPrimaryLocale",
      "the request uses the native parent query route",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(
      String(page.eval("globalThis.settlements")),
      "1",
      "exactly one settlement callback runs",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedActorPendingReplyAfterPageClosed(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n pending teardown");
  let resolveQuery: (value: unknown) => void = () => {};
  let queryStarted = false;
  attachActorWindow(actor, page.sandbox, {
    sendQuery: () => {
      queryStarted = true;
      return new Promise((resolve) => {
        resolveQuery = resolve;
      });
    },
    sendAsyncMessage: () => {},
  });
  const captured = captureConsoleMessages();
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.outcome = "pending";
      NRI18n.getPrimaryBrowserLocaleMapped().then(
        () => { globalThis.outcome = "resolved"; },
        () => { globalThis.outcome = "rejected"; },
      );
      globalThis.listenerCalls = 0;
      NRI18n.addLocaleChangeListener(() => {
        globalThis.listenerCalls++;
      }).catch(() => {});
    `);
    for (let i = 0; i < 100 && !queryStarted; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(queryStarted, "the pending request reached the parent query");

    // Destroy the content global while the parent query is still in flight.
    page.nuke();
    resolveQuery("fr-FR");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertNoTeardownErrors(captured.messages, "closed NRI18n promise reply");

    // A locale message arriving after teardown must also stay silent.
    actor.receiveMessage({ name: "I18n:LocaleChanged", data: "fr-FR" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertNoTeardownErrors(captured.messages, "closed NRI18n locale delivery");
  } finally {
    captured.stop();
  }
}

async function testPackagedActorLiveDeliveryAfterTeardown(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n live after teardown");
  attachActorWindow(actor, page.sandbox, {
    sendQuery: () => Promise.resolve("de-DE"),
    sendAsyncMessage: () => {},
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.outcome = "pending";
      NRI18n.getPrimaryBrowserLocaleMapped().then(
        (value) => { globalThis.outcome = "ok:" + value; },
        (error) => { globalThis.outcome = "rejected:" + error; },
      );
    `);
    const outcome = await waitForSandboxOutcome(
      page.eval,
      "outcome",
      (value) => value !== "pending",
      "a fresh live page still receives its reply",
    );
    assertEquals(
      outcome,
      "ok:de-DE",
      "live-page delivery remains normal after a torn-down page",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedActorRegisterAndUnregisterReplies(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n registration");
  const sent: Array<{ name: string; data: unknown }> = [];
  attachActorWindow(actor, page.sandbox, {
    sendQuery: () => Promise.resolve("en-US"),
    sendAsyncMessage: (name: string, data: unknown) => {
      sent.push({ name, data });
    },
  });
  try {
    actor.actorCreated();
    assert(
      !Object.prototype.hasOwnProperty.call(actor, "receiveMessage"),
      "actorCreated must not install an instance receiveMessage handler",
    );
    page.eval(`
      globalThis.deliveries = 0;
      globalThis.lastLocale = "";
      globalThis.listener = (locale) => {
        globalThis.deliveries++;
        globalThis.lastLocale = locale;
      };
      globalThis.regOutcome = "pending";
      NRI18n.addLocaleChangeListener(globalThis.listener).then(
        () => { globalThis.regOutcome = "resolved"; },
        (error) => { globalThis.regOutcome = "rejected:" + error; },
      );
    `);
    assertEquals(
      sent[0]?.name,
      "I18n:RegisterListener",
      "first listener registers with the parent",
    );
    actor.receiveMessage({ name: "I18n:RegisterListener:Ack" });
    const regOutcome = await waitForSandboxOutcome(
      page.eval,
      "regOutcome",
      (value) => value !== "pending",
      "registration settles",
    );
    assertEquals(regOutcome, "resolved", "registration ack resolves");

    actor.receiveMessage({ name: "I18n:LocaleChanged", data: "de" });
    assertEquals(
      String(page.eval("globalThis.deliveries")),
      "1",
      "registered listener receives one locale delivery",
    );
    assertEquals(
      String(page.eval("globalThis.lastLocale")),
      "de",
      "registered listener receives the new locale",
    );

    page.eval(`
      globalThis.unregOutcome = "pending";
      NRI18n.removeLocaleChangeListener(globalThis.listener).then(
        () => { globalThis.unregOutcome = "resolved"; },
        (error) => { globalThis.unregOutcome = "rejected:" + error; },
      );
    `);
    assertEquals(
      sent[1]?.name,
      "I18n:UnregisterListener",
      "last listener unregisters with the parent",
    );
    actor.receiveMessage({ name: "I18n:UnregisterListener:Ack" });
    const unregOutcome = await waitForSandboxOutcome(
      page.eval,
      "unregOutcome",
      (value) => value !== "pending",
      "unregistration settles",
    );
    assertEquals(unregOutcome, "resolved", "unregistration ack resolves");
    actor.receiveMessage({ name: "I18n:LocaleChanged", data: "fr" });
    assertEquals(
      String(page.eval("globalThis.deliveries")),
      "1",
      "removed listener receives no further deliveries",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedActorRegisterErrorReply(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n register error");
  attachActorWindow(actor, page.sandbox, {
    sendQuery: () => Promise.resolve("en-US"),
    sendAsyncMessage: () => {},
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.deliveryCount = 0;
      globalThis.listener = () => { globalThis.deliveryCount++; };
      globalThis.regOutcome = "pending";
      NRI18n.addLocaleChangeListener(globalThis.listener).then(
        () => { globalThis.regOutcome = "resolved"; },
        (error) => { globalThis.regOutcome = "rejected:" + error; },
      );
    `);
    actor.receiveMessage({
      name: "I18n:RegisterListener:Error",
      data: "register denied",
    });
    const outcome = await waitForSandboxOutcome(
      page.eval,
      "regOutcome",
      (value) => value !== "pending",
      "registration error settles",
    );
    assertEquals(
      outcome,
      "rejected:register denied",
      "registration error rejects with the parent message",
    );
    assertEquals(
      String(page.eval("globalThis.deliveryCount")),
      "0",
      "no locale delivery happens for a rejected registration",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedActorUnregisterErrorReply(): Promise<void> {
  const Child = loadPackagedActor("NRI18nChild");
  const actor = new Child();
  const page = openActorSandbox("NRI18n unregister error");
  attachActorWindow(actor, page.sandbox, {
    sendQuery: () => Promise.resolve("en-US"),
    sendAsyncMessage: () => {},
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.listener = () => {};
      globalThis.regOutcome = "pending";
      NRI18n.addLocaleChangeListener(globalThis.listener).then(
        () => { globalThis.regOutcome = "resolved"; },
        (error) => { globalThis.regOutcome = "rejected:" + error; },
      );
    `);
    actor.receiveMessage({ name: "I18n:RegisterListener:Ack" });
    await waitForSandboxOutcome(
      page.eval,
      "regOutcome",
      (value) => value !== "pending",
      "registration settles before unregister error",
    );
    page.eval(`
      globalThis.unregOutcome = "pending";
      NRI18n.removeLocaleChangeListener(globalThis.listener).then(
        () => { globalThis.unregOutcome = "resolved"; },
        (error) => { globalThis.unregOutcome = "rejected:" + error; },
      );
    `);
    actor.receiveMessage({
      name: "I18n:UnregisterListener:Error",
      data: "unregister denied",
    });
    const outcome = await waitForSandboxOutcome(
      page.eval,
      "unregOutcome",
      (value) => value !== "pending",
      "unregistration error settles",
    );
    assertEquals(
      outcome,
      "rejected:unregister denied",
      "unregistration error rejects with the parent message",
    );
  } finally {
    page.nuke();
  }
}

async function testPackagedAutomotorReadOnlyRoutes(): Promise<void> {
  const Child = loadPackagedActor("NROSAutomotorChild");
  const actor = new Child() as PackagedActor & {
    actorCreated(): void;
    receiveMessage?: unknown;
  };
  const page = openActorSandbox("NROSAutomotor read-only");
  const queries: string[] = [];
  attachActorWindow(actor, page.sandbox, {
    sendQuery: (name: string) => {
      queries.push(name);
      switch (name) {
        case "OSAutomotor:IsPlatformSupported":
          return Promise.resolve("true");
        case "OSAutomotor:IsEnabled":
          return Promise.resolve("false");
        case "OSAutomotor:GetInstalledVersion":
          return Promise.resolve("1.2.3");
        default:
          return Promise.reject(new Error(`unexpected query ${name}`));
      }
    },
    sendAsyncMessage: () => {},
  });
  try {
    actor.actorCreated();
    page.eval(`
      globalThis.outcome = "pending";
      Promise.all([
        OSAutomotor.isPlatformSupported(),
        OSAutomotor.isEnabled(),
        OSAutomotor.getInstalledVersion(),
      ]).then(
        (values) => { globalThis.outcome = "ok:" + JSON.stringify(values); },
        (error) => { globalThis.outcome = "rejected:" + error; },
      );
    `);
    const outcome = await waitForSandboxOutcome(
      page.eval,
      "outcome",
      (value) => value !== "pending",
      "read-only Automotor routes settle",
    );
    assertEquals(
      outcome,
      'ok:[true,false,"1.2.3"]',
      "Automotor read-only queries preserve their result types",
    );
    assertEquals(
      queries.sort().join(","),
      [
        "OSAutomotor:GetInstalledVersion",
        "OSAutomotor:IsEnabled",
        "OSAutomotor:IsPlatformSupported",
      ].sort().join(","),
      "each Automotor export uses its native query route",
    );
  } finally {
    page.nuke();
  }
}

type LocaleMessage = {
  name: string;
  data: string;
};

function makeChild(contentWindow: unknown): NRI18nChild {
  const child = Object.create(NRI18nChild.prototype) as NRI18nChild;
  // The native contentWindow getter has no window slotted on a prototype-only
  // actor; give the synthetic child its own value for the helper to check.
  Object.defineProperty(child, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
  child._localeListeners = new Set();
  return child;
}

function deliverLocale(child: NRI18nChild, locale: string): void {
  child.receiveMessage(
    { name: "I18n:LocaleChanged", data: locale } as unknown as Parameters<
      NRI18nChild["receiveMessage"]
    >[0],
  );
}

function captureConsoleError(run: () => void): unknown[][] {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    run();
  } finally {
    console.error = original;
  }
  return calls;
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "logs listener failures and keeps notifying later listeners",
      fn: () => {
        const child = makeChild({ closed: false });
        const laterLocales: string[] = [];
        child._localeListeners.add(() => {
          throw new Error("listener exploded");
        });
        child._localeListeners.add((locale: string) => {
          laterLocales.push(locale);
        });

        const logged = captureConsoleError(() => deliverLocale(child, "fr"));

        assertEquals(logged.length, 1, "throwing listener is logged once");
        assert(
          logged[0].some((value) =>
            value instanceof Error && value.message === "listener exploded"
          ),
          "the original listener error reaches the log",
        );
        assertEquals(
          JSON.stringify(laterLocales),
          JSON.stringify(["fr"]),
          "later listeners still receive the locale",
        );
      },
    },
    {
      name: "silently drops teardown NotSupportedError from listeners",
      fn: () => {
        const child = makeChild({ closed: false });
        const laterLocales: string[] = [];
        child._localeListeners.add(() => {
          // The race between the alive check and the call happens before the
          // caller's try/catch would ever see it; teardown errors stay quiet.
          throw new DOMException(
            "Refusing to execute function from global in which script is disabled.",
            "NotSupportedError",
          );
        });
        child._localeListeners.add((locale: string) => {
          laterLocales.push(locale);
        });

        const logged = captureConsoleError(() => deliverLocale(child, "de"));

        assertEquals(logged.length, 0, "expected teardown failure is silent");
        assertEquals(
          JSON.stringify(laterLocales),
          JSON.stringify(["de"]),
          "subsequent listeners still receive the locale",
        );
      },
    },
    {
      name: "logs an unrelated NotSupportedError and notifies later listeners",
      fn: () => {
        const child = makeChild({ closed: false });
        const laterLocales: string[] = [];
        child._localeListeners.add(() => {
          throw new DOMException("unsupported operation", "NotSupportedError");
        });
        child._localeListeners.add((locale: string) => {
          laterLocales.push(locale);
        });

        const logged = captureConsoleError(() => deliverLocale(child, "it"));

        assertEquals(
          logged.length,
          1,
          "a live-page NotSupportedError reaches the listener error log",
        );
        assert(
          logged[0].some((value) =>
            value instanceof DOMException &&
            value.message === "unsupported operation"
          ),
          "the original live-page error is logged",
        );
        assertEquals(
          JSON.stringify(laterLocales),
          JSON.stringify(["it"]),
          "later listeners still receive the locale",
        );
      },
    },
    {
      name: "skips listeners for a closed content window",
      fn: () => {
        const child = makeChild({ closed: true });
        let calls = 0;
        child._localeListeners.add(() => calls++);

        const logged = captureConsoleError(() => deliverLocale(child, "ja"));

        assertEquals(calls, 0, "closed page receives no locale callback");
        assertEquals(logged.length, 0, "closed page teardown is silent");
      },
    },
    {
      name: "native actor read-only request settles once",
      fn: testPackagedActorReadOnlyRequestSettlesOnce,
    },
    {
      name: "native actor pending reply after page closed stays silent",
      fn: testPackagedActorPendingReplyAfterPageClosed,
    },
    {
      name: "native actor live page after teardown still receives replies",
      fn: testPackagedActorLiveDeliveryAfterTeardown,
    },
    {
      name: "native actor registration and unregistration acknowledgements",
      fn: testPackagedActorRegisterAndUnregisterReplies,
    },
    {
      name: "native actor registration error reply rejects",
      fn: testPackagedActorRegisterErrorReply,
    },
    {
      name: "native actor unregistration error reply rejects",
      fn: testPackagedActorUnregisterErrorReply,
    },
    {
      name: "native Automotor read-only query routes",
      fn: testPackagedAutomotorReadOnlyRoutes,
    },
  ];

  await runTests("NRI18nLocaleListener.test.mts", tests);
}
