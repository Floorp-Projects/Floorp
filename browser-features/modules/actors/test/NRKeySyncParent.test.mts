// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import { launchDevPorts } from "../../common/dev-port-offset.ts";
import { NRKeySyncParent } from "../NRKeySyncParent.sys.mts";
import type { KeySyncChangeResult } from "../../common/NRKeySyncTypes.ts";
import type { XulCombo } from "../../common/NRKeySyncCombo.ts";

interface KeySyncServiceModule {
  keySyncService: {
    init(): void;
    addListener(listener: unknown): void;
    removeListener(listener: unknown): void;
    changeKey(id: string, combo: XulCombo): KeySyncChangeResult;
    resetKey(id: string): KeySyncChangeResult;
  };
}

const { keySyncService } = ChromeUtils.importESModule(
  "resource://noraneko/modules/NRKeySyncService.sys.mjs",
) as KeySyncServiceModule;

interface FakeUri {
  spec: string;
  host: string;
  port: number;
  schemeIs(scheme: string): boolean;
}

function makeUri(
  spec: string,
  scheme: string,
  host: string,
  port: number,
): FakeUri {
  return {
    spec,
    host,
    port,
    schemeIs: (candidate) => candidate === scheme,
  };
}

function makeParent(
  uri: FakeUri,
  options: { framed?: boolean; mismatchedGlobal?: boolean } = {},
): NRKeySyncParent {
  const manager = { documentURI: uri };
  const browsingContext = {
    parent: options.framed === true ? {} : null,
    currentWindowGlobal: options.mismatchedGlobal === true ? {} : manager,
  };
  const parent = Object.create(NRKeySyncParent.prototype) as NRKeySyncParent;
  Object.defineProperty(parent, "manager", { value: manager });
  Object.defineProperty(parent, "browsingContext", { value: browsingContext });
  return parent;
}

function patchKeySyncService() {
  const service = keySyncService as unknown as Record<string, unknown>;
  const calls = {
    init: 0,
    changeKey: [] as Array<{ id: string; combo: XulCombo }>,
    resetKey: [] as string[],
  };
  Object.defineProperty(service, "init", {
    configurable: true,
    value: () => {
      calls.init++;
    },
  });
  Object.defineProperty(service, "addListener", {
    configurable: true,
    value: () => {},
  });
  Object.defineProperty(service, "removeListener", {
    configurable: true,
    value: () => {},
  });
  Object.defineProperty(service, "changeKey", {
    configurable: true,
    value: (id: string, combo: XulCombo): KeySyncChangeResult => {
      calls.changeKey.push({ id, combo });
      return { ok: true };
    },
  });
  Object.defineProperty(service, "resetKey", {
    configurable: true,
    value: (id: string): KeySyncChangeResult => {
      calls.resetKey.push(id);
      return { ok: true };
    },
  });
  return {
    calls,
    restore() {
      delete service.init;
      delete service.addListener;
      delete service.removeListener;
      delete service.changeKey;
      delete service.resetKey;
    },
  };
}

function testTrustedTopLevelSettingsDocumentsCanWrite(): void {
  const patched = patchKeySyncService();
  try {
    const trustedSettingsPort = launchDevPorts().port("settings");
    const cases = [
      makeUri(
        "chrome://noraneko-settings/content/index.html",
        "chrome",
        "noraneko-settings",
        -1,
      ),
      makeUri("about:hub", "about", "", -1),
      makeUri(
        `http://localhost:${trustedSettingsPort}/`,
        "http",
        "localhost",
        trustedSettingsPort,
      ),
    ];

    for (const uri of cases) {
      const parent = makeParent(uri);
      const result = parent.receiveMessage({
        name: "changeFirefoxKey",
        data: {
          id: "key_test",
          combo: { modifiers: "accel", key: "A" },
        },
      }) as KeySyncChangeResult;
      assert(result.ok, `${uri.spec} should be allowed to write`);
    }

    assertEquals(
      patched.calls.changeKey.length,
      cases.length,
      "each trusted settings document reaches the service",
    );
    assertEquals(
      patched.calls.init,
      cases.length,
      "trusted messages initialize the service once per message",
    );
  } finally {
    patched.restore();
  }
}

function testUntrustedDocumentsCannotWrite(): void {
  const patched = patchKeySyncService();
  try {
    const trustedSettingsPort = launchDevPorts().port("settings");
    const untrustedLoopback = makeUri(
      `http://localhost:${trustedSettingsPort + 1000}/`,
      "http",
      "localhost",
      trustedSettingsPort + 1000,
    );
    const chromeUri = makeUri(
      "chrome://noraneko-settings/content/index.html",
      "chrome",
      "noraneko-settings",
      -1,
    );
    const cases = [
      ["untrusted loopback port", makeParent(untrustedLoopback)],
      ["child frame", makeParent(chromeUri, { framed: true })],
      [
        "mismatched window global",
        makeParent(chromeUri, { mismatchedGlobal: true }),
      ],
    ] as const;

    for (const [label, parent] of cases) {
      const result = parent.receiveMessage({
        name: "resetFirefoxKey",
        data: { id: "key_test" },
      }) as KeySyncChangeResult;
      assertEquals(result.ok, false, `${label} write is rejected`);
      assertEquals(
        result.error,
        "Unauthorized document",
        `${label} receives the authorization error`,
      );
      assertEquals(
        parent.receiveMessage({ name: "getFirefoxKeys" }),
        undefined,
        `${label} cannot use the read bridge either`,
      );
    }

    assertEquals(
      patched.calls.resetKey.length,
      0,
      "untrusted senders never reach resetKey",
    );
    assertEquals(
      patched.calls.init,
      0,
      "untrusted senders do not initialize the privileged service",
    );
  } finally {
    patched.restore();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "trusted top-level settings documents can write",
      fn: testTrustedTopLevelSettingsDocumentsCanWrite,
    },
    {
      name: "untrusted documents cannot write",
      fn: testUntrustedDocumentsCannotWrite,
    },
  ];
  await runTests("NRKeySyncParent.test.mts", tests);
}
