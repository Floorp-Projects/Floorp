// SPDX-License-Identifier: MPL-2.0

import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ForwardButtonVisibility } from "../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts";
import {
  buildChromeExtrasCSS,
  type ChromeExtrasSettings,
  isLeptonFamilyDesign,
} from "../../designs/chrome-extras.ts";
import leptonForwardDefaultCSS from "./css/options/lepton-forward-button-default.css?inline";
import forwardCustomizationCSS from "./css/options/forward-button-customization.css?inline";

function hostedObserver(win: Window | null) {
  if (!win) return;
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
  ) as typeof import("../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts");
  if (!host.usesHostedForwardButtonVisibility(win)) return;
  return (listener: (value: ForwardButtonVisibility | null) => void) =>
    host.observeForwardButtonVisibility(win, listener);
}

export function followChromeExtrasCSS(
  win: Window | null,
  readSettings: () => ChromeExtrasSettings,
  readDesign: () => string,
  render: (css: string, settings: ChromeExtrasSettings) => void,
  observe = hostedObserver(win),
): void {
  const [visibility, setVisibility] = createSignal<
    ForwardButtonVisibility | null
  >(
    observe ? null : "user-setting",
  );
  if (observe) onCleanup(observe(setVisibility));
  createEffect(() => {
    const settings = readSettings();
    const design = readDesign();
    const effective = visibility() === "user-setting"
      ? settings
      : { ...settings, autohideForwardButton: false };
    let css = buildChromeExtrasCSS(effective, design);
    // Lepton's compatibility pref can change independently of the design
    // setting. The corrective rules have the same media query as the vendor.
    if (observe && effective.autohideForwardButton) {
      css += "\n" + forwardCustomizationCSS;
    } else if (observe && isLeptonFamilyDesign(design)) {
      css +=
        `\n@media -moz-pref("userChrome.autohide.forward_button") {\n${leptonForwardDefaultCSS}\n${forwardCustomizationCSS}\n}`;
    }
    render(css, settings);
  });
}
