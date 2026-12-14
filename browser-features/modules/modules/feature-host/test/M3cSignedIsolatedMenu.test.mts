// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import type {
  AppMenuAdapterConnection,
  AppMenuOwner,
} from "../AppMenuRegistry.sys.mts";
import type { M3cSignedFeatureHost } from "../M3cSignedExecution.sys.mts";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../package/FeaturePackageVerifier.ts";
import {
  assert,
  assertEquals,
  assertFacadeRejects,
  authorizationFor,
  bytesEqual,
  createSigningAuthority,
  hostModule,
  journalFile,
  readJournal,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import type { Hooks } from "./M3cSignedExecutionAcceptance.types.ts";
import {
  currentNormalWindow,
  openTestWindow,
  reloadBrowserDocument,
} from "./WindowPolicyTestUtils.ts";

const { HUB_PANEL_MENU_DEFINITION } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/HubPanelMenuFixtures.sys.mjs",
) as typeof import("../HubPanelMenuFixtures.sys.mts");
const { getSharedAppMenuRegistry, HUB_PANEL_MENU_TRIGGER_ID } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/AppMenuRegistry.sys.mjs",
  ) as typeof import("../AppMenuRegistry.sys.mts");
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);
const { getFeatureWindowIdentity } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
) as typeof import("../WindowIdentity.sys.mts");

function menuChildren() {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(
      proc.remoteType,
    )
  );
}

async function liveMenu(version: string) {
  const children = menuChildren();
  assertEquals(children.length, 1, "exactly one HUB menu child");
  const [proc] = children;
  const { osPid: pid, childID } = proc;
  const row = (await ChromeUtils.requestProcInfo()).children?.find((p) =>
    p.pid === pid
  );
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0 &&
      row?.childID === childID && row.type === "webIsolated" &&
      "webIsolated=" + row.origin === proc.remoteType &&
      row.windows?.length === 0,
    "dedicated signed HUB menu process has no tab windows",
  );
  assertEquals(
    await proc.getActor("NRWindowPolicyProcess").sendQuery("Health"),
    version,
    "health reports the pinned menu version",
  );
  return { proc, pid, childID };
}

async function exited(old: Awaited<ReturnType<typeof liveMenu>>) {
  const deadline = Date.now() + 8000;
  while (
    old.proc.canSend || (await ChromeUtils.requestProcInfo()).children?.some(
      (row) => row.pid === old.pid || row.childID === old.childID,
    )
  ) {
    if (Date.now() >= deadline) {
      throw new Error("retired HUB menu child did not exit");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

async function menuPackages() {
  const { featureId, fixtures } = HUB_PANEL_MENU_DEFINITION;
  const first = fixtures["hub-menu-v1"];
  const second = fixtures["hub-menu-v2"];
  const broken = fixtures["hub-menu-broken"];
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const { hostSchema, hostBuildId, runtimeBuildId } = hostModule
    .m0SignedPolicyBindingForTests();
  // The general verifier permits both capabilities for this test authority.
  // The isolated route must still reject anything except exactly app-menu.
  const policy = {
    ...auth.policy,
    hostSchema,
    hostBuildId,
    runtimeBuildId,
    allowedCapabilities: ["app-menu", "hub-pages"],
  };
  const authorization = { ...auth, policy };
  const sign = (
    fixture: typeof first,
    source = fixture.source,
    capabilities = fixture.compatibility.capabilities,
  ) =>
    signFeaturePackage(
      {
        featureId,
        version: fixture.version,
        releaseSequence: fixture === first ? 1 : 2,
        compatibility: { ...fixture.compatibility, capabilities },
      },
      source,
      authority.keyId,
      authority.keyPair.privateKey,
    );

  return { featureId, first, second, broken, authorization, sign };
}

async function checkMenuDocumentReadmission(host: M3cSignedFeatureHost) {
  const registry = getSharedAppMenuRegistry();
  const primary = currentNormalWindow();
  const primaryId = getFeatureWindowIdentity(primary);
  const win = await openTestWindow(false);
  const connections: AppMenuAdapterConnection[] = [];
  const removals: string[] = [];
  const attach = async (id: string) => {
    let owner: AppMenuOwner | undefined;
    const connection = registry.registerAdapter(win, {
      render(request) {
        if (request.enabled) owner = request.owner;
        return "rendered";
      },
      setEnabled(request, enabled) {
        if (enabled) owner = request;
      },
      remove() {
        removals.push(id);
      },
    });
    connections.push(connection);
    const deadline = Date.now() + 8000;
    while (!owner || !host.windowIdsForTests().includes(id)) {
      if (Date.now() >= deadline) throw new Error("HUB menu admission missing");
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    return { connection, owner };
  };
  try {
    await win.delayedStartupPromise;
    const original = getFeatureWindowIdentity(win);
    const old = await attach(original);
    await reloadBrowserDocument(win);
    const replacement = getFeatureWindowIdentity(win);
    assert(
      replacement !== original,
      "new chrome document receives its own window ID",
    );
    assertEquals(removals.join(","), original, "old menu removed once");
    assert(!registry.hasAdapter(win), "new document awaits its own adapter");
    assert(!host.windowIdsForTests().includes(original), "old ID detached");
    const fresh = await attach(replacement);
    const tabs = win.gBrowser.tabs.length;
    old.connection.notifyReady();
    old.connection.dispose();
    assert(
      !old.connection.invoke(fresh.owner),
      "old connection cannot open HUB",
    );
    assert(
      !old.connection.reportFailure(fresh.owner, new Error("old")),
      "old report cannot retire the live generation",
    );
    assertEquals(
      win.gBrowser.tabs.length,
      tabs,
      "late commands opened no tabs",
    );
    assert(fresh.connection.invoke(fresh.owner), "current menu can open HUB");
    assertEquals(
      win.gBrowser.tabs.length,
      tabs + 1,
      "new command opens one tab",
    );
    assert(
      host.windowIdsForTests().includes(primaryId),
      "primary window retained",
    );
    assertEquals(
      registry.diagnosticsForTests.pendingAcknowledgements,
      0,
      "no dangling readiness wait",
    );
    const selected = win.gBrowser.selectedTab;
    const strip = win.gBrowser.tabContainer;
    const store = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
    ).SessionStore;
    const claimed: XULElement[] = [];
    const claim = (event: Event) => {
      const tab = event.target as XULElement;
      win.gBrowser.hideTab(tab, "qa-hub-owner");
      if (
        tab.hidden &&
        store.getCustomTabValue(tab, "hiddenBy") === "qa-hub-owner"
      ) {
        claimed.push(tab);
      }
    };
    strip.addEventListener("TabOpen", claim, { once: true });
    try {
      const done = fresh.connection.invoke(fresh.owner);
      assertEquals(
        claimed.length,
        1,
        "another owner hid the tab inside TabOpen",
      );
      assert(
        !done && win.gBrowser.selectedTab === selected && claimed[0].hidden &&
          store.getCustomTabValue(claimed[0], "hiddenBy") === "qa-hub-owner" &&
          registry.hasAdapter(win),
        "a HUB command cannot override a new owner or steal selection",
      );
    } finally {
      strip.removeEventListener("TabOpen", claim);
      for (const tab of claimed) {
        if (tab.isConnected) win.gBrowser.removeTab(tab);
      }
    }
    const before = [...win.gBrowser.tabs];
    let opened: EventTarget | null = null;
    const disconnect = (event: Event) => {
      opened = event.target;
      fresh.connection.dispose();
    };
    strip.addEventListener("TabOpen", disconnect, { once: true });
    let completed: boolean;
    try {
      completed = fresh.connection.invoke(fresh.owner);
    } finally {
      strip.removeEventListener("TabOpen", disconnect);
    }
    assert(
      opened && !registry.hasAdapter(win),
      "connection retired inside native TabOpen",
    );
    assertEquals(
      win.gBrowser.tabs.length,
      before.length + 1,
      "keep the created tab",
    );
    assert(
      win.gBrowser.tabs.includes(opened) && !before.includes(opened) &&
        win.gBrowser.selectedTab === selected,
      "retired command cannot continue to select the new tab",
    );
    assert(
      !completed && !fresh.connection.invoke(fresh.owner),
      "interrupted command stays retired",
    );
    assertEquals(
      win.gBrowser.tabs.length,
      before.length + 1,
      "no retry from the stale connection",
    );
    win.close();
    const deadline = Date.now() + 8000;
    while (host.windowIdsForTests().includes(replacement)) {
      if (Date.now() >= deadline) throw new Error("HUB menu detach missing");
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assertEquals(
      removals.join(","),
      [original, replacement].join(","),
      "each document removed once",
    );
    assertEquals(
      registry.diagnosticsForTests.pendingAcknowledgements,
      0,
      "window close cancels the disconnected adapter's readiness wait",
    );
  } finally {
    for (const connection of connections) connection.dispose();
    if (!win.closed) win.close();
  }
}

export async function testSignedIsolatedMenu(): Promise<void> {
  const win = currentNormalWindow();
  await win.delayedStartupPromise;
  assert(
    win.document.getElementById(HUB_PANEL_MENU_TRIGGER_ID),
    "Core menu trigger ready",
  );
  const registry = getSharedAppMenuRegistry();
  assertEquals(
    registry.diagnosticsForTests.connections,
    0,
    "no automatic HUB adapter",
  );
  assertEquals(menuChildren().length, 0, "no pre-existing HUB menu process");

  const { featureId, first, second, broken, authorization, sign } =
    await menuPackages();
  const { policy } = authorization;

  const id = testId();
  const path = journalFile(id, featureId).path;
  const committed: Uint8Array[] = [];
  const hooks: Hooks = {
    isolatedWindowPolicyForTests: true,
    async afterDurableWriteForTests(snapshot) {
      const outcome = snapshot.lastOutcome;
      if (
        snapshot.pending === null && outcome && typeof outcome === "object" &&
        "txId" in outcome && outcome.txId === "update" &&
        "status" in outcome && outcome.status === "committed_pending_publish"
      ) {
        committed.push(await IOUtils.read(path));
      }
    },
  };
  const open = () =>
    signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
  const count = hostModule.m0PayloadEvaluationsForTests;
  const start = count();
  const pref = "nora.dev.hub_panel_menu_process";
  const prefs = Services.prefs;
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const enabled: string[] = [], removed: string[] = [];
  const fallbacks: (string | null)[] = [];
  const key = (owner: AppMenuOwner) => owner.hostEpoch + ":" + owner.generation;
  const connection = registry.registerAdapter(win, {
    render(request) {
      assertEquals(
        request.owner.featureId,
        featureId,
        "HUB owns the menu slot",
      );
      assertEquals(
        request.descriptor.command,
        "open-hub",
        "only the built-in HUB command",
      );
      assertEquals(request.url, "about:hub", "Core owns the destination");
      return "rendered";
    },
    setEnabled(owner, value) {
      if (value) enabled.push(key(owner));
    },
    remove(request) {
      removed.push(key(request.owner));
    },
    setFallback(reason) {
      fallbacks.push(reason);
    },
  });
  try {
    prefs.clearUserPref(pref);
    assert(!prefs.getBoolPref(pref, false), "no implicit process opt-in");
    await assertFacadeRejects(
      open().then((host) => host.close()),
      "invalid-test-hook",
    );
    assert(!await IOUtils.exists(path), "denied hook creates no journal");
    prefs.setBoolPref(pref, true);
    let host = await open();
    const revision = () => Number(host.diagnostics().revision);
    const stage = async (fixture: typeof first) => {
      const bytes = await sign(fixture);
      const verified = await verifySignedFeaturePackage(bytes, policy);
      const entry = await host.stage(bytes);
      assertEquals(
        entry.packageSha256,
        verified.packageSha256,
        "exact signed envelope",
      );
      assertEquals(entry.sourceSha256, fixture.digest, "exact menu source");
      assertEquals(entry.version, fixture.version, "exact menu version");
      return entry.packageSha256;
    };
    const seen = new Set<number>();
    const active = async (version: string, digest: string, n: number) => {
      const child = await liveMenu(version);
      assert(!seen.has(child.pid), "new PID for each menu activation");
      seen.add(child.pid);
      assertEquals(count(), start + n, "only the admitted menu evaluated");
      assertEquals(
        host.diagnostics().selectedPackageSha256,
        digest,
        "active envelope",
      );
      assertEquals(
        host.diagnostics().selectedHealth,
        "verified",
        "verified menu",
      );
      assertEquals(
        (await readJournal(id, featureId)).lifecycle.selectedDigest,
        digest,
        "durable menu selection",
      );
      const state = registry.diagnosticsForTests;
      assert(
        state.published && state.enabled && !state.pendingAcknowledgements,
        "one acknowledged Core menu",
      );
      assertEquals(enabled.length, n, "one enable per generation");
      assertEquals(new Set(enabled).size, n, "fresh owner per generation");
      assertEquals(
        removed.join(","),
        enabled.slice(0, -1).join(","),
        "only previous menu generations removed",
      );
      return child;
    };
    try {
      // The signature and manifest are valid, but the source differs from
      // the only menu implementation admitted by the isolated child.
      const unpinned = await sign(second, second.source + " ");
      const verified = await verifySignedFeaturePackage(unpinned, policy);
      const rejectInactive = async () => {
        const journal = await IOUtils.read(path);
        const evaluations = count();
        await assertFacadeRejects(host.stage(unpinned), "package-unavailable");
        assert(
          !host.metadata().some((entry) =>
            entry.packageSha256 === verified.packageSha256
          ),
          "unpinned package not admitted",
        );
        assert(
          bytesEqual(journal, await IOUtils.read(path)),
          "unpinned package leaves persisted intent untouched",
        );
        assertEquals(count(), evaluations, "no evaluation on pin mismatch");
        assertEquals(menuChildren().length, 0, "no child on pin mismatch");
      };
      await rejectInactive();
      assertEquals(
        fallbacks.at(-1),
        "verification-failed",
        "first pin mismatch leaves a Core HUB command",
      );
      const v1 = await stage(first);
      assertEquals(
        (await host.install("install", revision(), v1)).status,
        "succeeded",
        "install v1",
      );
      assertEquals(count(), start, "gate, stage and install inert");
      assertEquals(menuChildren().length, 0, "no process until enable");
      assertEquals(
        (await host.enable("enable", revision())).status,
        "succeeded",
        "enable v1",
      );
      const initial = await active(first.version, v1, 1);
      assertEquals(fallbacks.at(-1), null, "enabled menu replaces fallback");
      const before = await IOUtils.read(path);
      await checkMenuDocumentReadmission(host);
      assert(
        bytesEqual(before, await IOUtils.read(path)) &&
          (await liveMenu(first.version)).proc === initial.proc &&
          count() === start + 1,
        "document replacement leaves the signed journal, evaluation and dedicated child intact",
      );
      for (
        const bytes of [
          await sign(second, first.source),
          unpinned,
          await sign(broken),
          await sign(second, second.source, []),
          await sign(second, second.source, ["hub-pages"]),
          await sign(second, second.source, ["app-menu", "hub-pages"]),
        ]
      ) {
        const valid = await verifySignedFeaturePackage(bytes, policy);
        await assertFacadeRejects(host.stage(bytes), "package-unavailable");
        assert(
          !host.metadata().some((entry) =>
            entry.packageSha256 === valid.packageSha256
          ),
          "unrecognized menu not admitted",
        );
        assert(
          bytesEqual(before, await IOUtils.read(path)),
          "rejection leaves journal untouched",
        );
        assertEquals(count(), start + 1, "rejected menu never evaluated");
        assertEquals(fallbacks.at(-1), null, "healthy menu keeps ownership");
        assert(
          (await liveMenu(first.version)).proc === initial.proc &&
            registry.diagnosticsForTests.enabled && !removed.length &&
            enabled.length === 1,
          "original child and command survive rejection",
        );
      }
      const v2 = await stage(second);
      assertEquals(count(), start + 1, "v2 staging inert");
      assertEquals(
        (await host.update("update", revision(), v2)).status,
        "succeeded",
        "update v2",
      );
      await exited(initial);
      const updated = await active(second.version, v2, 2);
      assertEquals(
        (await host.rollback("rollback", revision())).status,
        "succeeded",
        "rollback v1",
      );
      await exited(updated);
      const restored = await active(first.version, v1, 3);
      await host.close();
      await exited(restored);

      // Replay the exact bytes captured in this synthetic test root. The
      // window-policy publication retry must not expand to a signed menu.
      assertEquals(committed.length, 1, "one v2 commit before publication");
      await IOUtils.write(path, committed[0]);
      host = await signedModule.reopenSignedFeatureHostForTests(
        id,
        featureId,
        true,
        authorization,
        { isolatedWindowPolicyForTests: true },
      );
      const fallback = await active(first.version, v1, 4);
      assertEquals(
        (await readJournal(id, featureId)).highWater?.packageSha256,
        v2,
        "fallback preserves v2 release floor",
      );
      assertEquals(
        (await host.disable("disable", revision())).status,
        "succeeded",
        "disable menu",
      );
      await exited(fallback);
      assertEquals(menuChildren().length, 0, "no remaining menu process");
      assertEquals(count(), start + 4, "disable does not evaluate");
      assertEquals(
        (await readJournal(id, featureId)).lifecycle.desiredEnabled,
        false,
        "durable disable",
      );
      assertEquals(
        removed.join(","),
        enabled.join(","),
        "all menu owners released exactly once",
      );
      const state = registry.diagnosticsForTests;
      assert(
        !state.staged && !state.published && !state.enabled &&
          !state.pendingAcknowledgements,
        "Core menu lease released",
      );
      assertEquals(fallbacks.at(-1), null, "an explicit stop leaves no button");
      await rejectInactive();
      assertEquals(fallbacks.at(-1), null, "pin mismatch preserves user stop");

      assertEquals(
        (await host.enable("before-child-loss", revision())).status,
        "succeeded",
        "reactivate the signed menu",
      );
      const lost = await active(first.version, v1, 5);
      const actor = lost.proc.getExistingActor("NRWindowPolicyProcess");
      assert(
        actor && lost.proc.canSend && menuChildren()[0] === lost.proc &&
          lost.proc.osPid === lost.pid && lost.proc.childID === lost.childID,
        "still the dedicated menu child verified above",
      );
      const offset = fallbacks.length;
      // Retire only this test actor without a host transaction. Core must
      // observe the failed heartbeat and restore access on its own.
      assertEquals(await actor.sendQuery("Stop"), true, "child retired");
      await exited(lost);
      const deadline = Date.now() + 8000;
      while (!(await readJournal(id, featureId)).lifecycle.blockedReason) {
        if (Date.now() >= deadline) {
          throw new Error("signed menu quarantine was not recorded");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      assertEquals(
        removed.join(","),
        enabled.join(","),
        "failed menu owner released exactly once",
      );
      assertEquals(
        fallbacks.slice(offset).join(","),
        "recovery-unavailable",
        "Core restores the built-in command without another facade call",
      );
      assertEquals(host.diagnostics().blocked, true, "lost child quarantined");
      assertEquals(menuChildren().length, 0, "no replacement child");
      assertEquals(count(), start + 5, "no automatic menu re-evaluation");
    } finally {
      await host.close();
    }
    assertEquals(fallbacks.at(-1), null, "close releases the fallback");
  } finally {
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    connection.dispose();
    await removeTestRoots(id);
  }
}

async function testRevokeDuringReplacement(
  fault: "prepared" | "rollback" | "terminal",
): Promise<void> {
  const win = currentNormalWindow();
  await win.delayedStartupPromise;
  const { featureId, first, second, authorization, sign } =
    await menuPackages();
  const registry = getSharedAppMenuRegistry();
  const enabled: AppMenuOwner[] = [], removed: AppMenuOwner[] = [];
  const fallback: (string | null)[] = [];
  const id = testId();
  const tx = "revoke-at-" + fault;
  const renders: boolean[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prefs = Services.prefs;
  const pref = "nora.dev.hub_panel_menu_process";
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const connection = registry.registerAdapter(win, {
    render(request) {
      renders.push(request.enabled);
      return "rendered";
    },
    setEnabled(owner, value) {
      if (value) enabled.push(owner);
    },
    remove(request) {
      removed.push(request.owner);
    },
    setFallback(reason) {
      fallback.push(reason);
    },
  });
  try {
    prefs.setBoolPref(pref, true);
    let host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      {
        isolatedWindowPolicyForTests: true,
        afterDurableWriteForTests(snapshot) {
          const outcome = snapshot.lastOutcome;
          if (
            snapshot.pending === null && outcome &&
            typeof outcome === "object" &&
            "txId" in outcome && outcome.txId === tx &&
            "status" in outcome && outcome.status === "succeeded"
          ) {
            entered.resolve();
            return release.promise;
          }
          return Promise.resolve();
        },
      },
    );
    try {
      const revision = () => Number(host.diagnostics().revision);
      const v1 = await host.stage(await sign(first));
      assertEquals(
        (await host.install("install", revision(), v1.packageSha256)).status,
        "succeeded",
        "install signed menu",
      );
      assertEquals(
        (await host.enable("enable", revision())).status,
        "succeeded",
        "enable signed menu",
      );
      const old = await liveMenu(first.version);
      const v2 = await host.stage(await sign(second));
      if (fault === "prepared" || fault === "rollback") {
        const rollback = fault === "rollback";
        const version = rollback ? second.version : first.version;
        const previous = rollback ? v2.packageSha256 : v1.packageSha256;
        const target = rollback ? v1.packageSha256 : v2.packageSha256;
        const index = rollback ? 1 : 0;
        let live = old;
        if (rollback) {
          assertEquals(
            (await host.update("setup-v2", revision(), v2.packageSha256))
              .status,
            "succeeded",
            "activate v2 before requesting rollback",
          );
          await exited(old);
          live = await liveMenu(second.version);
          const setup = await readJournal(id, featureId);
          assert(
            setup.lifecycle.rollbackDigest === v1.packageSha256 &&
              setup.lifecycle.selectedDigest === v2.packageSha256 &&
              removed.length === 1 && removed[0] === enabled[0],
            "v2 replaced v1 and retained its verified rollback target",
          );
        }
        const owner = enabled[index]!;
        assert(owner && enabled.length === index + 1, "one current menu owner");
        const before = revision();
        const submit = (key: string) =>
          rollback
            ? host.rollback(key, before)
            : host.update(key, before, v2.packageSha256);
        const path = journalFile(id, featureId).path;
        const priorBytes = await IOUtils.read(path);
        const evaluations = hostModule.m0PayloadEvaluationsForTests();
        await host.setNextWriteFaultForTests("before_replace");
        assertEquals(
          (await submit("before")).status,
          "storage_failed",
          "PREPARED was never written",
        );
        assert(
          revision() === before &&
            (await liveMenu(version)).proc === live.proc &&
            removed.length === index && registry.diagnosticsForTests.enabled &&
            !host.diagnostics().blocked &&
            bytesEqual(priorBytes, await IOUtils.read(path)),
          "known pre-replacement failure keeps the previous generation and journal",
        );
        await host.setNextWriteFaultForTests("after_replace");
        assertEquals(
          (await submit(tx)).status,
          "storage_failed",
          "PREPARED write is uncertain",
        );
        const journal = await readJournal(id, featureId);
        const pending = journal.lifecycle.pending;
        assert(
          pending && typeof pending === "object" && "phase" in pending &&
            pending.phase === "PREPARED" && "txId" in pending &&
            pending.txId === tx &&
            "op" in pending &&
            pending.op === (rollback ? "rollback" : "update") &&
            "targetDigest" in pending && pending.targetDigest === target &&
            journal.lifecycle.selectedDigest === previous &&
            journal.lifecycle.attempt === null &&
            journal.lifecycle.stateRevision === before + 1 &&
            journal.highWater?.packageSha256 === v2.packageSha256 &&
            journal.highWater.releaseSequence === 2 &&
            journal.lifecycle.desiredEnabled === true,
          "leave the interrupted replacement intact",
        );
        assertEquals(host.diagnostics().blocked, true, "blocked until reopen");
        const { gBrowser } = win;
        const selected = gBrowser.selectedTab;
        const tabs = Array.from(gBrowser.tabs);
        try {
          assert(
            !connection.invoke(owner) && selected === gBrowser.selectedTab &&
              tabs.length === gBrowser.tabs.length && tabs.every((tab, i) =>
                tab === gBrowser.tabs[i]
              ),
            "an uncertain write must retire the " + version +
              " command before administrative close",
          );
        } finally {
          const opened = gBrowser.selectedTab;
          if (!tabs.includes(opened)) {
            gBrowser.selectedTab = selected;
            gBrowser.removeTab(opened);
          }
        }
        assertEquals(removed.length, index + 1, "one removal per owner");
        assert(
          removed[index] === owner &&
            !registry.diagnosticsForTests.enabled &&
            !host.windowIdsForTests().length,
          "remove the uncertain owner once before administrative close",
        );
        await exited(live);
        assertEquals(
          fallback.at(-1),
          "recovery-unavailable",
          "Core fallback remains",
        );
        assertEquals(
          hostModule.m0PayloadEvaluationsForTests(),
          evaluations,
          "no evaluation of the replacement",
        );
        const pendingBytes = await IOUtils.read(path);
        await host.close();
        assert(
          bytesEqual(pendingBytes, await IOUtils.read(path)),
          "preserve PREPARED through close",
        );
        host = await signedModule.reopenSignedFeatureHostForTests(
          id,
          featureId,
          true,
          authorization,
          { isolatedWindowPolicyForTests: true },
        );
        const restored = await liveMenu(version);
        const state = await readJournal(id, featureId);
        assert(
          restored.childID !== live.childID &&
            state.lifecycle.pending === null &&
            state.lifecycle.attempt === null &&
            state.lifecycle.selectedDigest === previous &&
            state.highWater?.packageSha256 === v2.packageSha256 &&
            state.highWater.releaseSequence === 2 &&
            registry.diagnosticsForTests.enabled && !host.diagnostics().blocked,
          "the previous version recovers without lowering the v2 sequence floor",
        );
        const recovered = await IOUtils.read(path);
        const receipt = host.queryOutcome(tx);
        assert(
          receipt !== "outcome_unknown_or_expired" &&
            receipt.status === "failed_restored" &&
            receipt.selectedVersion === previous &&
            receipt.request.op === (rollback ? "rollback" : "update") &&
            JSON.stringify(await submit(tx)) === JSON.stringify(receipt) &&
            bytesEqual(recovered, await IOUtils.read(path)) &&
            (await liveMenu(version)).proc === restored.proc,
          "retry returns the restored outcome without another write or child",
        );
        assertEquals(
          hostModule.m0PayloadEvaluationsForTests(),
          evaluations + 1,
          "only the previous version is reevaluated",
        );
        return;
      }
      const update = host.update(tx, revision(), v2.packageSha256);
      let child: Awaited<ReturnType<typeof liveMenu>>;
      let invoked: boolean;
      let preserved: boolean;
      let lateRenders: boolean[];
      let acceptedFailure: boolean;
      try {
        const early = await Promise.race([entered.promise, update]);
        assert(!early, "v2 success is durable but its caller is still waiting");
        await exited(old);
        child = await liveMenu(second.version);
        assertEquals(enabled.length, 2, "two published generations");
        const owner = enabled[1]!;
        assert(
          owner.generation > enabled[0]!.generation &&
            registry.diagnosticsForTests.enabled,
          "v2 command is enabled before revocation",
        );
        const { gBrowser } = win;
        const selected = gBrowser.selectedTab;
        const tabs = Array.from(gBrowser.tabs);
        const start = renders.length;
        connection.notifyReady();
        assertEquals(
          renders.length,
          start + 1,
          "one active render before interruption",
        );
        assertEquals(renders.at(-1), true, "v2 notification is enabled");
        // The child loses permission while Core is still awaiting the final
        // write. Restoring the pref in the same turn cannot revive the owner.
        prefs.setBoolPref(pref, false);
        prefs.setBoolPref(pref, true);
        try {
          connection.notifyReady();
          lateRenders = renders.slice(start + 1);
          acceptedFailure = connection.reportFailure(
            owner,
            new Error("late after process loss"),
          );
          invoked = connection.invoke(owner);
          preserved = gBrowser.selectedTab === selected &&
            tabs.length === gBrowser.tabs.length &&
            tabs.every((tab, i) => gBrowser.tabs[i] === tab);
        } finally {
          const opened = gBrowser.selectedTab;
          if (!tabs.includes(opened)) {
            gBrowser.selectedTab = selected;
            gBrowser.removeTab(opened);
          }
        }
      } finally {
        release.resolve();
      }
      const result = await update;
      assert(
        !invoked && preserved,
        "revoked v2 command cannot open a tab before the terminal write returns",
      );
      assertEquals(
        lateRenders.length,
        0,
        "a revoked signed child cannot redraw the menu before cleanup",
      );
      assert(
        !acceptedFailure,
        "a late adapter report cannot replace the process fault",
      );
      await exited(child);
      assertEquals(
        result.status,
        "succeeded",
        "preserve the durable update receipt",
      );
      const journal = await readJournal(id, featureId);
      assertEquals(
        journal.lifecycle.blockedReason,
        "post-terminal-failure",
        "post-terminal quarantine",
      );
      assertEquals(
        JSON.stringify(host.queryOutcome(tx)),
        JSON.stringify(result),
        "replay is unchanged",
      );
      assertEquals(menuChildren().length, 0, "no replacement child");
      assert(
        removed.length === 2 &&
          removed.every((owner, i) => owner === enabled[i]),
        "each owner retired exactly once",
      );
      assertEquals(
        fallback.at(-1),
        "recovery-unavailable",
        "Core recovers access",
      );
    } finally {
      await host.close();
    }
    assertEquals(fallback.at(-1), null, "close releases Core fallback");
  } finally {
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    connection.dispose();
    await removeTestRoots(id);
  }
}

async function testInterruptedEnable(): Promise<void> {
  const firstWindow = currentNormalWindow();
  const { featureId, first, second, authorization, sign } =
    await menuPackages();
  const registry = getSharedAppMenuRegistry();
  const id = testId();
  const pref = "nora.dev.hub_panel_menu_process";
  const prefs = Services.prefs;
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const other = await openTestWindow(false);
  const connections: AppMenuAdapterConnection[] = [];
  const enabled: AppMenuOwner[] = [], removed: AppMenuOwner[] = [];
  let interrupted: AppMenuOwner | undefined;
  let interrupt = false;
  try {
    await Promise.all([
      firstWindow.delayedStartupPromise,
      other.delayedStartupPromise,
    ]);
    const windows = [firstWindow, other];
    const tabs = windows.map((w) => Array.from(w.gBrowser.tabs));
    const selected = windows.map((w) => w.gBrowser.selectedTab);
    for (const window of windows) {
      connections.push(registry.registerAdapter(window, {
        render: () => "rendered",
        setEnabled(owner, value) {
          if (!value) return;
          enabled.push(owner);
          if (!interrupt || interrupted) return;
          interrupted = owner;
          prefs.setBoolPref(pref, false);
          prefs.setBoolPref(pref, true);
        },
        remove(request) {
          removed.push(request.owner);
        },
      }));
    }
    prefs.setBoolPref(pref, true);
    const host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      { isolatedWindowPolicyForTests: true },
    );
    try {
      const revision = () => Number(host.diagnostics().revision);
      const v1 = await host.stage(await sign(first));
      assertEquals(
        (await host.install("install", revision(), v1.packageSha256)).status,
        "succeeded",
        "v1 installed",
      );
      assertEquals(
        (await host.enable("enable", revision())).status,
        "succeeded",
        "v1 enabled in both windows",
      );
      const child = await liveMenu(first.version);
      assert(
        enabled.length === 2 && enabled[0] === enabled[1],
        "one v1 owner enabled twice",
      );
      const v2 = await host.stage(await sign(second));
      interrupt = true;
      const result = await host.update(
        "interrupt",
        revision(),
        v2.packageSha256,
      );
      await exited(child);
      assert(
        interrupted && interrupted.generation > enabled[0].generation,
        "interrupted v2 from the first enable callback",
      );
      assertEquals(
        result.status,
        "failed_quarantined",
        "v2 cannot publish after revocation",
      );
      assertEquals(menuChildren().length, 0, "no replacement process survives");
      assertEquals(
        removed.filter((owner) => owner === interrupted).length,
        2,
        "both staged adapters release v2",
      );
      assert(
        connections.every((connection) => !connection.invoke(interrupted!)),
        "neither window accepts the command",
      );
      assert(
        windows.every((w, index) =>
          w.gBrowser.selectedTab === selected[index] &&
          w.gBrowser.tabs.length === tabs[index].length &&
          tabs[index].every((tab, i) => w.gBrowser.tabs[i] === tab)
        ),
        "neither window loses tabs or changes selection",
      );
      assertEquals(
        enabled.filter((owner) => owner === interrupted).length,
        1,
        "do not enable a second window after the first revokes v2",
      );
    } finally {
      await host.close();
    }
  } finally {
    for (const connection of connections) connection.dispose();
    if (!other.closed) other.close();
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    await removeTestRoots(id);
  }
}

async function testMenuResourceLimit(): Promise<void> {
  const win = currentNormalWindow();
  await win.delayedStartupPromise;
  const { featureId, first, second, authorization, sign } =
    await menuPackages();
  const { M0ModuleHost } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/M0ModuleHost.sys.mjs",
  ) as typeof import("../M0ModuleHost.sys.mts");
  const registry = getSharedAppMenuRegistry();
  const enabled: AppMenuOwner[] = [], removed: AppMenuOwner[] = [];
  const competitors: InstanceType<typeof M0ModuleHost>[] = [];
  const id = testId();
  const tx = "resource-limit";
  const prefs = Services.prefs;
  const pref = "nora.dev.hub_panel_menu_process";
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const connection = registry.registerAdapter(win, {
    render: () => "rendered",
    setEnabled(owner, value) {
      if (value) enabled.push(owner);
    },
    remove(request) {
      removed.push(request.owner);
    },
  });
  let held = 0, released = 0;
  const drain = async () => {
    await Promise.all(competitors.map((unit) => unit.stop("test-cleanup")));
  };
  try {
    prefs.setBoolPref(pref, true);
    let candidate: string, fallback: string;
    const host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      {
        isolatedWindowPolicyForTests: true,
        async afterDurableWriteForTests({ pending }) {
          if (
            !pending || typeof pending !== "object" ||
            !("txId" in pending) || pending.txId !== tx ||
            !("phase" in pending) || pending.phase !== "OLD_STOPPED" ||
            !("targetDigest" in pending)
          ) return;
          // Occupy all real Core slots after v1 retires, then release
          // them only when the journal has selected v1 for recovery.
          if (pending.targetDigest === candidate && held === 0) {
            for (let i = 0; i < 12; i++) {
              const peer = new M0ModuleHost(
                id,
                i + 1,
                "pressure",
                "",
                () => "{}",
                () => 0,
              );
              competitors.push(peer);
              for (let n = 0; n < 128; n++) {
                peer.scope.register(() => {
                  released++;
                });
                held++;
              }
            }
          } else if (pending.targetDigest === fallback && !released) {
            await drain();
          }
        },
      },
    );
    try {
      const revision = () => Number(host.diagnostics().revision);
      fallback = (await host.stage(await sign(first))).packageSha256;
      assertEquals(
        (await host.install("install", revision(), fallback)).status,
        "succeeded",
        "install signed v1",
      );
      assertEquals(
        (await host.enable("enable", revision())).status,
        "succeeded",
        "enable signed v1",
      );
      const old = await liveMenu(first.version);
      const owner = enabled[0]!;
      assert(owner && enabled.length === 1, "one live v1 owner");
      candidate = (await host.stage(await sign(second))).packageSha256;
      const before = revision();
      const count = hostModule.m0PayloadEvaluationsForTests();
      const outcome = await host.update(tx, before, candidate);
      assertEquals(held, 1536, "v2 encountered the full Core budget");
      assertEquals(
        released,
        held,
        "all competing scopes returned before fallback",
      );
      assertEquals(
        outcome.status,
        "failed_restored",
        "no stranded v2 lease blocks v1 recovery",
      );
      await exited(old);
      const restored = await liveMenu(first.version);
      const record = await readJournal(id, featureId);
      assert(
        restored.childID !== old.childID &&
          record.lifecycle.selectedDigest === fallback &&
          record.lifecycle.pending === null &&
          record.lifecycle.attempt === null &&
          record.highWater?.packageSha256 === candidate &&
          !host.diagnostics().blocked,
        "v1 recovers in a fresh child while retaining the signed high-water mark",
      );
      assertEquals(
        hostModule.m0PayloadEvaluationsForTests(),
        count + 1,
        "only the fallback evaluated",
      );
      assertEquals(removed.length, 1, "only the former v1 delivery removed");
      assertEquals(enabled.length, 2, "only v1 and its replacement enabled");
      assert(
        removed[0] === owner && enabled[1]!.generation > owner.generation &&
          registry.diagnosticsForTests.enabled && !connection.invoke(owner),
        "the retired owner cannot invoke the replacement",
      );
      const path = journalFile(id, featureId).path;
      const bytes = await IOUtils.read(path);
      assert(
        JSON.stringify(await host.update(tx, before, candidate)) ===
            JSON.stringify(outcome) &&
          bytesEqual(bytes, await IOUtils.read(path)) &&
          (await liveMenu(first.version)).proc === restored.proc,
        "retry returns the same receipt without a write or a new child",
      );
      assertEquals(
        (await host.update("retry-with-capacity", revision(), candidate))
          .status,
        "succeeded",
        "a fresh update can use the returned capacity",
      );
      await exited(restored);
      await liveMenu(second.version);
      assertEquals(enabled.length, 3, "v2 delivered exactly once");
      assertEquals(removed.length, 2, "restored delivery removed exactly once");
    } finally {
      await host.close();
    }
  } finally {
    await drain();
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    connection.dispose();
    await removeTestRoots(id);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedIsolatedMenu.test.mts", [{
    name:
      "isolated signed HUB menu admits exact opted-in pins and retains Core ownership",
    fn: testSignedIsolatedMenu,
  }, {
    name: "revocation during signed HUB enable prevents arming a second window",
    fn: testInterruptedEnable,
  }, {
    name:
      "a signed HUB child revoked during terminal persistence loses command authority immediately",
    fn: () => testRevokeDuringReplacement("terminal"),
  }, {
    name:
      "an uncertain update retires the old HUB child before administrative close",
    fn: () => testRevokeDuringReplacement("prepared"),
  }, {
    name:
      "an uncertain rollback retires v2 before close and restores v2 on reopen",
    fn: () => testRevokeDuringReplacement("rollback"),
  }, {
    name:
      "a full Core resource budget cannot strand an unowned signed menu generation",
    fn: testMenuResourceLimit,
  }]);
}
