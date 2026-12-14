// SPDX-License-Identifier: MPL-2.0

import { createEffect, onCleanup } from "solid-js";
import type { MultirowNewtabPlacement } from "../../../../modules/modules/feature-host/MultirowNewtabPlacement.sys.mts";
import insideCSS from "./css/options/multirowtab-show-newtab-button-in-tabbar.css?inline";
import endCSS from "./css/options/multirowtab-show-newtab-button-at-end.css?inline";
import { followWindowPolicy } from "./window-policy.ts";
import { acquireWindowStyle } from "./window-style.ts";

function hostedObserver(window: Window | null) {
  if (!window) return;
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/MultirowNewtabPlacement.sys.mjs",
  ) as typeof import("../../../../modules/modules/feature-host/MultirowNewtabPlacement.sys.mts");
  if (!host.usesHostedMultirowNewtabPlacement(window)) return;
  return (listener: (value: MultirowNewtabPlacement | null) => void) =>
    host.observeMultirowNewtabPlacement(window, listener);
}

export function followMultirowNewtabSetting(
  doc: Document,
  isMultirow: () => boolean,
  insideEnabled: () => boolean,
  observe?: ReturnType<typeof hostedObserver>,
): void {
  const placement = followWindowPolicy<MultirowNewtabPlacement>(
    "multirow new tab",
    "user-setting",
    () => observe ?? hostedObserver(doc.defaultView),
  );
  createEffect(() => {
    const policy = placement.value();
    if (!isMultirow() || !policy) return;
    const inside = policy === "user-setting" && insideEnabled();
    onCleanup(
      inside
        ? acquireWindowStyle(
          doc,
          "floorp-newtabbuttoninmultirowtabbbar",
          insideCSS,
        )
        : acquireWindowStyle(
          doc,
          "floorp-newtabbuttonatendofmultirowtabbar",
          endCSS,
        ),
    );
  });
}
