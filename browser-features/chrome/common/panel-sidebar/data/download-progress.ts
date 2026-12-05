/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type Accessor, createSignal } from "solid-js";
import {
  DEFAULT_DOWNLOADS_PROGRESS_STATE,
  type DownloadsProgressState,
  normalizeDownloadsAttention,
  normalizeDownloadsPercentComplete,
} from "../utils/download-progress.ts";

type DownloadsIndicatorView = {
  hasDownloads: boolean;
  percentComplete: number;
  attention: string;
};

type DownloadsIndicatorData = {
  addView(view: DownloadsIndicatorView): void;
  removeView(view: DownloadsIndicatorView): void;
};

type DownloadsCommonModule = {
  DownloadsCommon: {
    getIndicatorData(window: Window): DownloadsIndicatorData;
  };
};

export type PanelDownloadsProgressController = {
  progress: Accessor<DownloadsProgressState>;
  dispose: () => void;
};

export function createPanelDownloadsProgress(
  targetWindow: Window,
): PanelDownloadsProgressController {
  const [progress, setProgress] = createSignal<DownloadsProgressState>(
    DEFAULT_DOWNLOADS_PROGRESS_STATE,
  );

  try {
    const { DownloadsCommon } = ChromeUtils.importESModule(
      "moz-src:///browser/components/downloads/DownloadsCommon.sys.mjs",
    ) as DownloadsCommonModule;
    const indicatorData = DownloadsCommon.getIndicatorData(targetWindow);

    const view: DownloadsIndicatorView = {
      set hasDownloads(value: boolean) {
        setProgress((previous) => ({
          ...previous,
          hasDownloads: value === true,
        }));
      },
      get hasDownloads() {
        return progress().hasDownloads;
      },
      set percentComplete(value: number) {
        setProgress((previous) => ({
          ...previous,
          percentComplete: normalizeDownloadsPercentComplete(value),
        }));
      },
      get percentComplete() {
        return progress().percentComplete;
      },
      set attention(value: string) {
        setProgress((previous) => ({
          ...previous,
          attention: normalizeDownloadsAttention(value),
        }));
      },
      get attention() {
        return progress().attention;
      },
    };

    indicatorData.addView(view);
    return {
      progress,
      dispose: () => {
        indicatorData.removeView(view);
      },
    };
  } catch (error) {
    console.error(
      "[PanelSidebar] Failed to initialize downloads progress",
      error,
    );
    return { progress, dispose: () => {} };
  }
}
