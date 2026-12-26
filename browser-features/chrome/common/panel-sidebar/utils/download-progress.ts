/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Panel } from "./type.ts";

export const DOWNLOADS_STATIC_PANEL_URL = "floorp//downloads";

export type DownloadsAttention =
  | ""
  | "success"
  | "info"
  | "warning"
  | "severe";

export interface DownloadsProgressState {
  hasDownloads: boolean;
  percentComplete: number;
  attention: DownloadsAttention;
}

export const DEFAULT_DOWNLOADS_PROGRESS_STATE: DownloadsProgressState = {
  hasDownloads: false,
  percentComplete: -1,
  attention: "",
};

export function isDownloadsStaticPanel(
  panel: Pick<Panel, "type" | "url">,
): boolean {
  return panel.type === "static" && panel.url === DOWNLOADS_STATIC_PANEL_URL;
}

export function normalizeDownloadsAttention(
  value: unknown,
): DownloadsAttention {
  switch (value) {
    case "success":
    case "info":
    case "warning":
    case "severe":
      return value;
    default:
      return "";
  }
}

export function normalizeDownloadsPercentComplete(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return -1;
  }
  if (value < 0) {
    return -1;
  }
  return Math.min(100, Math.floor(value));
}

export function shouldShowDownloadsProgress(
  state: DownloadsProgressState,
): boolean {
  return state.percentComplete >= 0;
}

export function downloadsProgressRingPercent(
  state: DownloadsProgressState,
): number {
  if (!shouldShowDownloadsProgress(state)) {
    return 0;
  }
  return Math.max(10, state.percentComplete);
}

export function normalizeDownloadsProgressState(
  state: Partial<DownloadsProgressState>,
): DownloadsProgressState {
  return {
    hasDownloads: state.hasDownloads === true,
    percentComplete: normalizeDownloadsPercentComplete(state.percentComplete),
    attention: normalizeDownloadsAttention(state.attention),
  };
}
