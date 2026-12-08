// SPDX-License-Identifier: MPL-2.0

import { createEffect, createSignal, onCleanup } from "solid-js";
import type { BackButtonVisibility } from "../../../../modules/modules/feature-host/BackButtonVisibility.sys.mts";
import type { ForwardButtonVisibility } from "../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts";
import {
  buildChromeExtrasCSS,
  type ChromeExtrasSettings,
  isLeptonFamilyDesign,
} from "../../designs/chrome-extras.ts";
import leptonForwardDefaultCSS from "./css/options/lepton-forward-button-default.css?inline";
import forwardCustomizationCSS from "./css/options/forward-button-customization.css?inline";
import leptonBackDefaultCSS from "./css/options/lepton-back-button-default.css?inline";
import backCustomizationCSS from "./css/options/back-button-customization.css?inline";

function hostedForwardObserver(win: Window | null) {
  if (!win) return;
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
  ) as typeof import("../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts");
  if (!host.usesHostedForwardButtonVisibility(win)) return;
  return (listener: (value: ForwardButtonVisibility | null) => void) =>
    host.observeForwardButtonVisibility(win, listener);
}

function hostedBackObserver(win: Window | null) {
  if (!win) return;
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/BackButtonVisibility.sys.mjs",
  ) as typeof import("../../../../modules/modules/feature-host/BackButtonVisibility.sys.mts");
  if (!host.usesHostedBackButtonVisibility(win)) return;
  return (listener: (value: BackButtonVisibility | null) => void) =>
    host.observeBackButtonVisibility(win, listener);
}

export function followChromeExtrasCSS(
  win: Window | null,
  readSettings: () => ChromeExtrasSettings,
  readDesign: () => string,
  render: (css: string, settings: ChromeExtrasSettings) => void,
  observeForward = hostedForwardObserver(win),
  observeBack = hostedBackObserver(win),
): void {
  const [forwardVisibility, setForwardVisibility] = createSignal<
    ForwardButtonVisibility | null
  >(
    observeForward ? null : "user-setting",
  );
  const [backVisibility, setBackVisibility] = createSignal<
    BackButtonVisibility | null
  >(observeBack ? null : "user-setting");
  if (observeForward) onCleanup(observeForward(setForwardVisibility));
  if (observeBack) onCleanup(observeBack(setBackVisibility));
  createEffect(() => {
    const settings = readSettings();
    const design = readDesign();
    const effective = {
      ...settings,
      autohideForwardButton: forwardVisibility() === "user-setting" &&
        settings.autohideForwardButton,
      autohideBackButton: backVisibility() === "user-setting" &&
        settings.autohideBackButton,
    };
    let css = buildChromeExtrasCSS(effective, design);
    // Lepton's compatibility pref can change independently of the design
    // setting. The corrective rules have the same media query as the vendor.
    const lepton = isLeptonFamilyDesign(design);
    if (observeForward && effective.autohideForwardButton) {
      css += "\n" + forwardCustomizationCSS;
    } else if (observeForward && lepton) {
      css +=
        `\n@media -moz-pref("userChrome.autohide.forward_button") {\n${leptonForwardDefaultCSS}\n${forwardCustomizationCSS}\n}`;
    }
    if (observeBack && effective.autohideBackButton) {
      css += "\n" + backCustomizationCSS;
    } else if (observeBack && lepton) {
      css +=
        `\n@media -moz-pref("userChrome.autohide.back_button") {\n${leptonBackDefaultCSS}\n${backCustomizationCSS}\n}`;
    }
    render(css, settings);
  });
}
