// SPDX-License-Identifier: MPL-2.0

import { createEffect } from "solid-js";
import type {
  FindbarPlacement,
  FindbarPlacementListener,
} from "../../../../modules/modules/feature-host/FindbarPlacement.sys.mts";
import topFindbarCSS from "./css/options/move_page_inside_searchbar.css?inline";
import { followWindowPolicy } from "./window-policy.ts";
import { acquireWindowStyle, installWindowStyle } from "./window-style.ts";

const TOP_STYLE = "floorp-searchbartop";

function hostedObserver(window: Window | null) {
  if (!window) return;
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../../../../modules/modules/feature-host/FindbarPlacement.sys.mts");
  if (!host.usesHostedFindbarPlacement(window)) return;
  return (listener: FindbarPlacementListener) =>
    host.observeFindbarPlacement(window, listener);
}

export function followFindbarPlacementSetting(
  doc: Document,
  enabled: () => boolean,
  observe?: ReturnType<typeof hostedObserver>,
): void {
  const placement = followWindowPolicy<FindbarPlacement>(
    "findbar",
    "top",
    () => observe ?? hostedObserver(doc.defaultView),
  );
  createEffect(() => {
    if (placement.value() === "top" && enabled()) {
      installWindowStyle(doc, TOP_STYLE, topFindbarCSS);
    }
  });
}

/** Keep the findbar above page content in this document until released. */
export function acquireTopFindbarPlacement(doc: Document): () => void {
  return acquireWindowStyle(doc, TOP_STYLE, topFindbarCSS);
}
