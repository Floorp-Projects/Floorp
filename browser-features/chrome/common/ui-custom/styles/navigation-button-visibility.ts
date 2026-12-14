// SPDX-License-Identifier: MPL-2.0

import { createEffect, onCleanup } from "solid-js";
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
import { followWindowPolicy } from "./window-policy.ts";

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
  observeForward?: ReturnType<typeof hostedForwardObserver>,
  observeBack?: ReturnType<typeof hostedBackObserver>,
): void {
  // A subscription can synchronously dispose this root. Solid cannot clean
  // up observers or effects registered after that disposal has returned.
  let retired = false;
  onCleanup(() => {
    retired = true;
  });
  const forward = followWindowPolicy<ForwardButtonVisibility>(
    "forward button",
    "user-setting",
    () => observeForward ?? hostedForwardObserver(win),
  );
  if (retired) return;
  const back = followWindowPolicy<BackButtonVisibility>(
    "back button",
    "user-setting",
    () => observeBack ?? hostedBackObserver(win),
  );
  if (retired) return;
  createEffect(() => {
    if (retired) return;
    const settings = readSettings();
    if (retired) return;
    const design = readDesign();
    if (retired) return;
    const effective = {
      ...settings,
      autohideForwardButton: forward.value() === "user-setting" &&
        settings.autohideForwardButton,
      autohideBackButton: back.value() === "user-setting" &&
        settings.autohideBackButton,
    };
    let css = buildChromeExtrasCSS(effective, design);
    // Lepton's compatibility pref can change independently of the design
    // setting. The corrective rules have the same media query as the vendor.
    const lepton = isLeptonFamilyDesign(design);
    if (forward.hosted && effective.autohideForwardButton) {
      css += "\n" + forwardCustomizationCSS;
    } else if (forward.hosted && lepton) {
      css +=
        `\n@media -moz-pref("userChrome.autohide.forward_button") {\n${leptonForwardDefaultCSS}\n${forwardCustomizationCSS}\n}`;
    }
    if (back.hosted && effective.autohideBackButton) {
      css += "\n" + backCustomizationCSS;
    } else if (back.hosted && lepton) {
      css +=
        `\n@media -moz-pref("userChrome.autohide.back_button") {\n${leptonBackDefaultCSS}\n${backCustomizationCSS}\n}`;
    }
    if (!retired) render(css, settings);
  });
}
