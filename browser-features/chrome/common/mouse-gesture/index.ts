/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { noraComponent, NoraComponentBase } from "#features-chrome/utils/base";
import { materializeExtensionControlledMouseUp } from "./context-menu-extension-control.ts";
import { migrateLegacyContextMenuTimingUserPref } from "./context-menu-migration.ts";
import { mouseGestureService } from "./service.ts";

export { mouseGestureService } from "./service.ts";
export type {
  GestureAction,
  GestureDirection,
  GesturePattern,
  MouseGestureConfig,
} from "./config.ts";
export {
  getConfig,
  isEnabled,
  patternToString,
  setConfig,
  setEnabled,
  stringToPattern,
} from "./config.ts";
export { GestureDisplay } from "./components/GestureDisplay.tsx";

@noraComponent(import.meta.hot)
export default class MouseGesture extends NoraComponentBase {
  static ctx: typeof mouseGestureService | null = null;

  init(): void {
    const ctx = mouseGestureService;
    MouseGesture.ctx = ctx;
    ctx.attachToWindow(window);
    const runIdleMaintenance = () => {
      void migrateLegacyContextMenuTimingUserPref();
      // Restarting or crashing can interrupt same-session materialization.
      // Retry it off the startup path without loading extension modules for
      // profiles that have never used extension-controlled preferences.
      if (!ctx.isEnabled()) {
        void materializeExtensionControlledMouseUp({
          skipIfNoSettingsFile: true,
        });
      }
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(runIdleMaintenance, { timeout: 5000 });
    } else {
      setTimeout(runIdleMaintenance, 1000);
    }
  }
}
