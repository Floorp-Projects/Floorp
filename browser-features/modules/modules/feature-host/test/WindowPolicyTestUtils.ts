// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { FeatureDefinition } from "../FeatureHostTypes.ts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
import {
  authorizationFor,
  createSigningAuthority,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";

const { BrowserWindowTracker } = ChromeUtils.importESModule(
  "resource:///modules/BrowserWindowTracker.sys.mjs",
);
const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);

const { clearTimeout, setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

export async function reloadBrowserDocument(win: Window): Promise<void> {
  const topic = "browser-delayed-startup-finished";
  const original = win.document;
  await new Promise<void>((resolve, reject) => {
    const listener: nsIObserver = {
      observe(subject: nsISupports | null) {
        if (subject !== win || win.document === original) return;
        finish();
        resolve();
      },
    };
    const finish = () => {
      Services.obs.removeObserver(listener, topic);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      finish();
      const replaced = win.document !== original;
      const ready = (win as Window & {
        gBrowserInit?: { delayedStartupFinished: boolean };
      }).gBrowserInit?.delayedStartupFinished;
      reject(
        new Error(
          `missing replacement browser startup (replaced=${replaced}, state=${win.document.readyState}, ready=${ready})`,
        ),
      );
    }, 15_000);
    Services.obs.addObserver(listener, topic);
    try {
      win.location.reload();
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

export function currentNormalWindow(): Window {
  const win = BrowserWindowTracker.getTopWindow({ private: false }) as
    | Window
    | null;
  assert(
    win && !win.closed && !PrivateBrowsingUtils.isWindowPrivate(win),
    "normal runner window",
  );
  return win;
}

export async function openTestWindow(isPrivate: boolean): Promise<Window> {
  const args = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  args.data = "about:blank";
  const win = await BrowserWindowTracker.promiseOpenWindow({
    args,
    private: isPrivate,
    features: "width=640,height=480",
    remote: true,
    fission: true,
  }) as Window;
  if (PrivateBrowsingUtils.isWindowPrivate(win) !== isPrivate) {
    win.close();
    throw new Error("test window opened with the wrong privacy mode");
  }
  return win;
}

export async function exerciseSignedWindowPolicy<P extends string>(
  definition: FeatureDefinition,
  observe: (window: Window, listener: (value: P | null) => void) => () => void,
  v1Policy: P,
  v2Policy: P,
): Promise<void> {
  const win = currentNormalWindow();
  const { featureId, fixtures } = definition;
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const id = testId();
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    {
      ...auth,
      policy: {
        ...auth.policy,
        allowedCapabilities: fixtures.v1.compatibility.capabilities,
      },
    },
  );
  const values: (P | null)[] = [];
  let unsubscribe: (() => void) | undefined;
  const lateValues: (P | null)[] = [];
  let lateWindow: Window | undefined;
  let unsubscribeLate: (() => void) | undefined;
  try {
    unsubscribe = observe(
      win,
      (value) => values.push(value),
    );
    const stage = async (version: "v1" | "v2", releaseSequence: number) => {
      const fixture = fixtures[version];
      assertEquals(fixture.version, version, "pinned version");
      assertEquals(
        fixture.compatibility.runtimeBuildIds.join(","),
        Services.appinfo.appBuildID,
        "fixture pins only the locked Runtime build",
      );
      assertEquals(
        fixture.compatibility.capabilities.join(","),
        featureId,
        "fixture requests only its own capability",
      );
      const bytes = await signFeaturePackage(
        {
          featureId,
          version,
          releaseSequence,
          compatibility: fixture.compatibility,
        },
        fixture.source,
        authority.keyId,
        authority.keyPair.privateKey,
      );
      const staged = await host.stage(bytes);
      assertEquals(
        staged.sourceSha256,
        fixture.digest,
        "signed source matches the pinned artifact",
      );
      assertEquals(
        staged.version,
        version,
        "verified envelope version matches the pinned version",
      );
      assertEquals(
        staged.releaseSequence,
        releaseSequence,
        "verified envelope release sequence",
      );
      return staged.packageSha256;
    };
    const revision = () => {
      const revision = host.diagnostics().revision;
      assert(
        typeof revision === "number",
        "signed host reports a numeric revision",
      );
      return revision;
    };
    const v1 = await stage("v1", 1);
    assertEquals(
      (await host.install("policy-signed-install", revision(), v1)).status,
      "succeeded",
      "signed install",
    );
    assertEquals(
      values.length,
      1,
      "staging and installation publish no placement",
    );
    assertEquals(values[0], null, "initial observation is unowned");
    assertEquals(
      (await host.enable("policy-signed-enable", revision())).status,
      "succeeded",
      "signed enable",
    );
    assertEquals(
      values.at(-1),
      v1Policy,
      "signed v1 follows the user's setting",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      v1,
      "v1 envelope is active",
    );
    const v2 = await stage("v2", 2);
    assert(v1 !== v2, "different versions have distinct signed envelopes");
    assertEquals(
      (await host.update("policy-signed-update", revision(), v2)).status,
      "succeeded",
      "signed update",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      v2,
      "v2 envelope is active",
    );
    assertEquals(values.at(-1), v2Policy, "signed v2 selects its policy");
    lateWindow = await openTestWindow(false);
    unsubscribeLate = observe(lateWindow, (value) => lateValues.push(value));
    const deadline = Date.now() + 10_000;
    while (lateValues.at(-1) !== v2Policy && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    assertEquals(lateValues.at(-1), v2Policy, "late normal window receives v2");
    assert(
      !lateValues.includes(v1Policy),
      "late window never observes stale v1",
    );
    assertEquals(
      (await host.rollback("policy-signed-rollback", revision())).status,
      "succeeded",
      "signed rollback",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      v1,
      "rollback selects the original signed package",
    );
    assertEquals(
      values.at(-1),
      v1Policy,
      "signed rollback restores the setting",
    );
    assertEquals(
      lateValues.at(-1),
      v1Policy,
      "rollback updates the late window",
    );
  } finally {
    try {
      await host.close();
      assert(
        host.cleanupDiagnosticsForTests().proven,
        "signed window scopes released",
      );
      if (unsubscribe) {
        assertEquals(
          values.at(-1),
          null,
          "closing the signed host releases placement",
        );
      }
      if (unsubscribeLate) {
        assertEquals(
          lateValues.at(-1),
          null,
          "closing the signed host releases the late window",
        );
      }
      await removeTestRoots(id);
    } finally {
      unsubscribeLate?.();
      lateWindow?.close();
      unsubscribe?.();
    }
  }
}

export function findbarChildren() {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType)
  );
}

export async function liveFindbarChild(version: string) {
  const children = findbarChildren();
  assertEquals(children.length, 1, "exactly one Findbar child");
  const [proc] = children;
  const { osPid: pid, childID } = proc;
  const row = (await ChromeUtils.requestProcInfo()).children?.find((child) =>
    child.pid === pid
  );
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0 &&
      row?.type === "webIsolated" && row.childID === childID &&
      proc.remoteType === "webIsolated=" + row.origin &&
      row.windows?.length === 0,
    "dedicated policy process with no tab windows",
  );
  const actor = proc.getActor("NRWindowPolicyProcess");
  assertEquals(
    await actor.sendQuery("Health"),
    version,
    "child reports pinned policy version",
  );
  return { proc, pid, childID };
}

export async function waitForFindbarExit(
  old: Awaited<ReturnType<typeof liveFindbarChild>>,
) {
  // Gecko releases the keepalive asynchronously. Require the actual process
  // to disappear, not just removal of the placement in the parent.
  const deadline = Date.now() + 8000;
  while (
    old.proc.canSend || (await ChromeUtils.requestProcInfo()).children?.some(
      (child) => child.pid === old.pid || child.childID === old.childID,
    )
  ) {
    if (Date.now() >= deadline) {
      throw new Error("retired Findbar child did not exit");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}
