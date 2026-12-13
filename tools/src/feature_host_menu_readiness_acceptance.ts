// SPDX-License-Identifier: MPL-2.0

// Linux dev assembly. Exercise the actual chrome adapter and shared registry
// with a manual owner, without loading a Feature package.
// deno run -A tools/src/feature_host_menu_readiness_acceptance.ts
import { runNativeQA } from "./feature_host_native_qa.ts";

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
  } finally {
    if (lease) registry.revoke(lease);
    claim.release();
    if (marker.parentNode) marker.replaceWith(anchor);
    panel.hide();
  }
`;

if (import.meta.main) {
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
  }]);
}
