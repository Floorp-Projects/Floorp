/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createEffect, onCleanup } from "solid-js";
import { splitViewConfig } from "./data/config.js";
import {
  clearSplitHandles,
  updateHandles,
} from "./components/split-view-splitters.js";
import {
  destroyLayoutPicker,
  initLayoutPicker,
} from "./components/split-view-layout-picker.js";
import {
  destroyToolbarButtonEnhancement,
  initToolbarButtonEnhancement,
} from "./components/split-view-toolbar-button.js";
import splitViewStyles from "./styles/split-view.css?inline";
import { createPatchState } from "./patches/patch-state.js";
import { patchTabpanels } from "./patches/tabpanels-patch.js";
import { patchSplitViewWrapper } from "./patches/wrapper-patch.js";
import { initContextMenu } from "./patches/context-menu.js";
import { initSplitViewEvents } from "./patches/event-listeners.js";
import { initActivePaneTracker } from "./patches/active-pane-tracker.js";
import { initSessionRestore } from "./patches/session-restore.js";
import { initOpenTabsPickerEscape } from "./patches/opentabs-picker-escape.js";
import {
  destroyPaneDrag,
  initPaneDrag,
  updatePaneDragGrips,
} from "./components/split-view-pane-drag.js";
import {
  destroyTabDrop,
  initTabDrop,
} from "./components/split-view-tab-drop.js";
import { applyLayout, applyLayoutAttribute } from "./layout.js";
import type { SplitViewLayout } from "./data/types.js";

/**
 * SplitViewManager orchestrates monkey-patching of Firefox's built-in
 * 2-pane split view system to support N panes (2-4) with multiple layouts.
 */
export class SplitViewManager {
  private styleElement: HTMLStyleElement | null = null;
  private logger: ConsoleInstance;

  constructor(logger: ConsoleInstance) {
    this.logger = logger;
  }

  init(): void {
    const logger = this.logger;
    const releases: Array<() => void> = [];
    let starting = true;
    let retired = false;
    const stop = () => {
      retired = true;
      // Unload can run while a native registration is still on the stack.
      // Wait for that call to finish before disposing its result.
      if (starting) return;
      let failed = false;
      for (const release of releases.splice(0).reverse()) {
        try {
          release();
        } catch {
          failed = true;
        }
      }
      if (failed) {
        logger.warn("[split-view] Could not release every registration");
      }
    };

    onCleanup(stop);
    try {
      logger.debug("Initializing SplitViewManager");
      releases.push(() => this.removeStyles());
      this.injectStyles();
      if (retired) return;

      releases.push(clearSplitHandles);
      const panels = patchTabpanels(
        logger,
        createPatchState(),
        (panelIds: string[], layout: SplitViewLayout) => {
          if (retired) return;
          applyLayoutAttribute(logger, layout, panelIds.length);
          if (retired) return;
          updateHandles(panelIds, layout);
          if (!retired) updatePaneDragGrips(logger, panelIds);
        },
      );
      if (panels) releases.push(() => panels.unpatch());
      if (retired) return;
      const wrapper = patchSplitViewWrapper(logger);
      if (wrapper) releases.push(() => wrapper.unpatch());
      if (retired) return;

      const doc = document;
      for (
        const id of [
          "floorp_openInSplitView",
          "floorp_addPaneToSplitView",
          "floorp_moveTabToPane",
        ]
      ) {
        releases.push(() => doc.getElementById(id)?.remove());
      }
      // Record the inverse before the first listener can be attached.
      // Components without a separate disposer use Solid's current owner.
      for (
        const [start, release] of [
          [initContextMenu],
          [initLayoutPicker, destroyLayoutPicker],
          [initToolbarButtonEnhancement, destroyToolbarButtonEnhancement],
          [initSplitViewEvents],
          [initActivePaneTracker],
          [initSessionRestore],
          [initOpenTabsPickerEscape],
          [initPaneDrag, destroyPaneDrag],
          [initTabDrop, destroyTabDrop],
        ] as const
      ) {
        if (retired) return;
        if (release) releases.push(release);
        start(logger);
      }
      if (retired) return;

      createEffect(() => {
        const config = splitViewConfig();
        logger.debug(
          `[effect] layout config changed: ${config.layout}, maxPanes=${config.maxPanes}`,
        );
        if (!retired) applyLayout(logger);
      });
    } catch (error) {
      retired = true;
      throw error;
    } finally {
      starting = false;
      if (retired) stop();
    }
  }

  // ===== Style injection =====

  private injectStyles(): void {
    this.styleElement = document?.createElement(
      "style",
    ) as HTMLStyleElement;
    if (this.styleElement) {
      this.styleElement.id = "floorp-split-view-styles";
      this.styleElement.textContent = splitViewStyles;
      document?.head?.appendChild(this.styleElement);
      this.logger.debug("[styles] injected split-view CSS");
    }
  }

  private removeStyles(): void {
    this.styleElement?.remove();
    this.styleElement = null;
  }
}
