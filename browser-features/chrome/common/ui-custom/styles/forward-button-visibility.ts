// SPDX-License-Identifier: MPL-2.0

import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ForwardButtonVisibility } from "../../../../modules/modules/feature-host/ForwardButtonVisibility.sys.mts";
import {
  buildChromeExtrasCSS,
  type ChromeExtrasSettings,
  isLeptonFamilyDesign,
} from "../../designs/chrome-extras.ts";
import leptonForwardDefaultCSS from "./css/options/lepton-forward-button-default.css?inline";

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
    if (visibility() === "user-setting" || !settings.autohideForwardButton) {
      render(buildChromeExtrasCSS(settings, design), settings);
      return;
    }
    const css = buildChromeExtrasCSS({
      ...settings,
      autohideForwardButton: false,
    }, design);
    // The vendored Lepton sheet also hides Forward via a profile-wide pref.
    // Keep its effect in legacy windows and cancel it only in this window.
    render(
      isLeptonFamilyDesign(design) ? css + "\n" + leptonForwardDefaultCSS : css,
      settings,
    );
  });
}
