// SPDX-License-Identifier: MPL-2.0

// Linux dev or bundled test assembly. Exercise the actual chrome adapter and shared registry
// with a manual owner, without loading a Feature package.
// deno run -A tools/src/feature_host_menu_readiness_acceptance.ts
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const {getSharedAppMenuRegistry, HUB_PANEL_MENU_FEATURE_ID:featureId} = load("AppMenuRegistry");
  const registry = getSharedAppMenuRegistry();
  const diagnostics = () => registry.diagnosticsForTests;
  check(windows().length === 1 && !PrivateBrowsingUtils.isWindowPrivate(first) &&
    load("HubPanelMenuBootstrap").hubPanelMenuStartupSelectionForTests() === "manual",
    "one normal window with manual HUB activation");
  await until(() => registry.hasAdapter(first), "chrome HUB adapter registered");
  check(diagnostics().connections === 1 && !diagnostics().staged, "one idle adapter");
  const doc = first.document, panel = first.PanelUI;
  const menuOpen = () => doc.getElementById("PanelUI-menu-button").getAttribute("open") === "true";
  const buttons = () => doc.querySelectorAll("#appMenu-floorp-hub-button");
  const settings = () => doc.getElementById("appMenu-settings-button");
  async function close() {
    panel.hide();
    await until(() => panel.panel.state === "closed" && !menuOpen(), "menu closed");
    // Allow the actual mutation observers to run. A timeout must not count
    // as acknowledgement just because it also removes a pending waiter.
    await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
  }
  await panel.show();
  await until(() => panel.panel.state === "open" && menuOpen() && settings(), "real Settings item");
  const anchor = settings(), marker = doc.createComment("deferred Settings");
  const failures = [];
  const claim = registry.claimHost(featureId, nonce);
  let lease;
  try {
    anchor.replaceWith(marker);
    await close();
    check(!settings() && !buttons().length, "Settings absent before publication");
    lease = registry.beginGeneration({featureId, hostEpoch:nonce, generation:1},
      failure => failures.push(failure), () => true);
    registry.stageDescriptor(lease, {command:"open-hub"});
    const {signal} = new first.AbortController();
    await registry.stageAndWait(lease, [first], signal);
    await registry.publishAndWait(lease, [first], signal);
    registry.prepareEnable(lease);
    registry.enable(lease);
    const ready = () => !failures.length && diagnostics().enabled &&
      diagnostics().pendingAcknowledgements === 0;
    check(ready() && !buttons().length, "closed menu accepted a deferred delivery");
    async function openWithoutSettings() {
      await panel.show();
      await until(() => panel.panel.state === "open" && menuOpen(), "menu opened");
      check(!settings() && !buttons().length && diagnostics().pendingAcknowledgements === 1 &&
        !failures.length, "open menu waits for Settings");
    }
    await openWithoutSettings();
    await close();
    check(ready() && !settings() && !buttons().length,
      "closing before Settings defers the pending delivery without a timeout or failure");
    await openWithoutSettings();
    marker.replaceWith(anchor);
    await until(() => buttons().length || failures.length, "late Settings delivery");
    const button = buttons()[0];
    check(ready() && buttons().length === 1 && !button.disabled &&
      button.previousElementSibling === anchor && button.getClientRects().length &&
      !button.hasAttribute("data-floorp-feature-host-fallback"),
      "reopening and completing Settings mounts one enabled owned button");
    check(!registry.revoke(lease).length && !button.isConnected && !buttons().length &&
      !diagnostics().pendingAcknowledgements && !failures.length, "revocation collects the delivery");
    // The adapter and its anchor are ready. A zero budget expires before
    // any new synchronous ACK, irrespective of the native timer queue.
    for (const generation of [2, 3, 4]) {
      lease = registry.beginGeneration({featureId, hostEpoch:nonce, generation},
        failure => failures.push(failure), () => true);
      registry.stageDescriptor(lease, {command:"open-hub"});
      const stage = generation === 2;
      if (!stage) await registry.stageAndWait(lease, [first], signal);
      if (generation === 4) {
        await registry.publishAndWait(lease, [first], signal);
        registry.prepareEnable(lease);
        registry.enable(lease);
        check(ready() && buttons().length === 1 && !buttons()[0].disabled &&
          buttons()[0].previousElementSibling === anchor,
          "a fresh generation on the same connection can publish normally");
      } else {
        const phase = stage ? "stage" : "publish";
        let rejection;
        try {
          if (stage) await registry.stageAndWait(lease, [first], signal, 0);
          else await registry.publishAndWait(lease, [first], signal, 0);
        } catch (error) {
          rejection = error.message;
        }
        check(rejection === "app-menu adapter readiness timed out",
          phase + " cannot acknowledge an elapsed budget");
        await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
        let refused = false;
        try { registry.enable(lease); } catch { refused = true; }
        check(refused && !diagnostics().enabled && !diagnostics().pendingAcknowledgements &&
          !Array.from(buttons()).some(node => !node.disabled) && !failures.length,
          phase + " leaves no invokable button or outstanding acknowledgement");
      }
      check(!registry.revoke(lease).length && !buttons().length &&
        !diagnostics().staged && !diagnostics().published && !failures.length,
        "revocation collects generation " + generation);
    }
  } finally {
    if (lease) registry.revoke(lease);
    claim.release();
    if (marker.parentNode) marker.replaceWith(anchor);
    panel.hide();
  }
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length) throw new Error("Expected no arguments or --bundled-test");
  await runNativeQA("feature-menu-readiness", exercise, () => [{
    boot: "close-before-settings",
    prefs: {
      "nora.dev.hub_menu_feature": true,
      "nora.dev.hub_menu_manual_host": true,
      "noraneko.features.enabled": JSON.stringify({
        common: ["./hub-panel-menu/index.ts"],
        static: [],
      }),
    },
  }], assembly);
}
