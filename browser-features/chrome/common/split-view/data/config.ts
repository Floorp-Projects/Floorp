/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  type Accessor,
  createEffect,
  createSignal,
  onCleanup,
  type Setter,
} from "solid-js";
import { createRootHMR } from "@nora/solid-xul";
import {
  DEFAULT_CONFIG,
  DEFAULT_PANE_SIZES,
  PREF_SPLIT_VIEW_CONFIG,
  PREF_SPLIT_VIEW_PANE_SIZES,
  type SplitViewConfig,
  type SplitViewPaneSizes,
} from "./types.js";

// The chrome loader instantiates this module separately in each window.
// Failure to identify the window must never grant profile access.
export const splitViewWindowOnly = (() => {
  try {
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    );
    return PrivateBrowsingUtils.isWindowPrivate(window) !== false;
  } catch {
    return true;
  }
})();

function deepEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const VALID_LAYOUTS = new Set([
  "horizontal",
  "vertical",
  "grid-2x2",
  "grid-3pane-left-main",
  "grid-3pane-right-main",
  "grid-3pane-top-main",
  "grid-3pane-bottom-main",
]);

function clampRatio(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n)
    ? Math.max(0, Math.min(1, n))
    : 0.5;
}

function parseConfig(raw: Partial<SplitViewConfig>): SplitViewConfig {
  if (
    !raw.layout ||
    !VALID_LAYOUTS.has(raw.layout) ||
    typeof raw.maxPanes !== "number" ||
    !Number.isInteger(raw.maxPanes) ||
    raw.maxPanes < 2 ||
    raw.maxPanes > 4
  ) {
    return DEFAULT_CONFIG;
  }
  return { layout: raw.layout, maxPanes: raw.maxPanes };
}

function parsePaneSizes(raw: Partial<SplitViewPaneSizes>): SplitViewPaneSizes {
  return {
    flexRatios: Array.isArray(raw.flexRatios) &&
        raw.flexRatios.every((v: unknown) => typeof v === "number")
      ? raw.flexRatios.map(clampRatio)
      : DEFAULT_PANE_SIZES.flexRatios,
    gridColRatio: clampRatio(raw.gridColRatio),
    gridRowRatio: clampRatio(raw.gridRowRatio),
  };
}

// A fallback can drive the UI without becoming a new persisted value. Keep
// lossy reads (unknown fields, defaulted or clamped values) read-only.
function createPreference<T extends object>(
  key: string,
  initial: T,
  decode: (value: Partial<T>) => T,
): [Accessor<T>, Setter<T>] {
  if (splitViewWindowOnly) {
    return createSignal<T>(initial, { equals: deepEquals });
  }
  const prefs = Services.prefs;
  const currentBytes = () =>
    prefs.getPrefType(key) === prefs.PREF_INVALID
      ? null
      : prefs.getStringPref(key);
  let observed: string | null | undefined;
  function read(): T {
    observed = undefined;
    try {
      const raw = currentBytes();
      if (raw === null) {
        observed = null;
        return initial;
      }
      const input: unknown = JSON.parse(raw);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return initial;
      }
      const value = decode(input);
      if (
        Object.keys(input).length === Object.keys(value).length &&
        Object.entries(value).every(([k, v]) =>
          Object.hasOwn(input, k) && deepEquals(Reflect.get(input, k), v)
        )
      ) {
        observed = raw;
      }
      return value;
    } catch {
      return initial;
    }
  }

  let previous = read();
  const [value, setValue] = createSignal<T>(previous, { equals: deepEquals });
  createEffect(() => {
    const next = value();
    if (observed === undefined || deepEquals(next, previous)) return;
    try {
      if (observed === currentBytes()) {
        prefs.setStringPref(key, JSON.stringify(next));
      }
    } catch {
      observed = undefined;
      console.error("[SplitView] Cannot update preference", key);
    }
  });

  const observer = () => {
    previous = read();
    setValue(() => previous);
  };
  prefs.addObserver(key, observer);
  onCleanup(() => prefs.removeObserver(key, observer));
  return [value, setValue];
}

export const [splitViewConfig, setSplitViewConfig] = createRootHMR(
  () => createPreference(PREF_SPLIT_VIEW_CONFIG, DEFAULT_CONFIG, parseConfig),
  import.meta.hot,
);

export const [splitViewPaneSizes, setSplitViewPaneSizes] = createRootHMR(
  () =>
    createPreference(
      PREF_SPLIT_VIEW_PANE_SIZES,
      DEFAULT_PANE_SIZES,
      parsePaneSizes,
    ),
  import.meta.hot,
);
