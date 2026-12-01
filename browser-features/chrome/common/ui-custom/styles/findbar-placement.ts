// SPDX-License-Identifier: MPL-2.0

import { createEffect, createSignal, onCleanup } from "solid-js";
import type {
  FindbarPlacement,
  FindbarPlacementListener,
} from "../../../../modules/modules/feature-host/FindbarPlacement.sys.mts";
import topFindbarCSS from "./css/options/move_page_inside_searchbar.css?inline";

const STYLE_ID = "floorp-searchbartop";
const references = new WeakMap<Element, number>();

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
  observe = hostedObserver(doc.defaultView),
): void {
  const [placement, setPlacement] = createSignal<FindbarPlacement | null>(null);
  if (observe) onCleanup(observe(setPlacement));
  createEffect(() => {
    if ((!observe || placement() === "top") && enabled()) {
      onCleanup(acquireTopFindbarPlacement(doc));
    }
  });
}

/** Keep the findbar above page content in this document until released. */
export function acquireTopFindbarPlacement(doc: Document): () => void {
  let style = doc.getElementById(STYLE_ID);
  if (style && !references.has(style)) return () => {};
  if (!style) {
    if (!doc.head) return () => {};
    style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    style.id = STYLE_ID;
    style.textContent = topFindbarCSS;
    doc.head.appendChild(style);
  }

  references.set(style, (references.get(style) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = references.get(style)! - 1;
    if (remaining > 0) {
      references.set(style, remaining);
    } else {
      references.delete(style);
      style.remove();
    }
  };
}
