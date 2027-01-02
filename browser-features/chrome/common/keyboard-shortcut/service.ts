/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { _setConfig, getConfig, isEnabled, setEnabled } from "./config.ts";
import { KeyboardShortcutController } from "./controller.ts";
import { createRootHMR } from "@nora/solid-xul";
import { createEffect, onCleanup } from "solid-js";
import type { KeyboardShortcutConfig } from "./type.ts";
import type { KeyboardShortcutFocusStoreReader } from "./editable-focus.ts";

const FOCUS_PARENT_MODULE =
  "resource://noraneko/actors/NRKeyboardShortcutFocusParent.sys.mjs";

function loadRemoteFocusStore(): KeyboardShortcutFocusStoreReader | null {
  try {
    const actorModule = ChromeUtils.importESModule(FOCUS_PARENT_MODULE) as {
      nrKeyboardShortcutFocusStore?: KeyboardShortcutFocusStoreReader;
    };
    return actorModule.nrKeyboardShortcutFocusStore ?? null;
  } catch (_error) {
    // Missing remote state deliberately preserves the pre-guard behavior.
    return null;
  }
}

/** Each browser window owns the service and controllers loaded in its realm. */
export class KeyboardShortcutService {
  private controllers: Map<Window, KeyboardShortcutController> = new Map();
  private controllerUnloadListeners: Map<Window, () => void> = new Map();
  private lastConfigString = "";
  private readonly remoteFocusStore: KeyboardShortcutFocusStoreReader | null;

  constructor(
    remoteFocusStore = loadRemoteFocusStore(),
    private readonly targetWindow: Window = window,
  ) {
    this.remoteFocusStore = remoteFocusStore;
    onCleanup(() => this.destroyAllControllers());
    this.initialize();

    createEffect(() => {
      const config = getConfig();
      const configString = JSON.stringify(config);
      const enabled = isEnabled();

      if (this.lastConfigString && this.lastConfigString !== configString) {
        this.destroyAllControllers();
        if (enabled) {
          this.attachToWindow(this.targetWindow);
        }
      }

      this.lastConfigString = configString;
    });

    createEffect(() => {
      const enabled = isEnabled();
      if (enabled) {
        this.attachToWindow(this.targetWindow);
      } else {
        this.destroyAllControllers();
      }
    });
  }

  public attachToWindow(win: Window): void {
    // Cross-realm ownership keeps the first closing window alive through the
    // remaining window. Each realm must control only its own browser window.
    if (win !== this.targetWindow || win.closed) return;

    if (this.controllers.has(win)) {
      return;
    }

    if (isEnabled()) {
      const controller = new KeyboardShortcutController(
        win,
        this.remoteFocusStore,
      );
      this.controllers.set(win, controller);

      // Mark the window as having a controller attached
      // deno-lint-ignore no-explicit-any
      (win as any).__keyboardShortcutControllerAttached = true;

      const onUnload = () => this.detachController(win);
      this.controllerUnloadListeners.set(win, onUnload);
      win.addEventListener("unload", onUnload, { once: true });
    }
  }

  private detachController(win: Window): void {
    const controller = this.controllers.get(win);
    if (!controller) return;

    controller.destroy();
    this.controllers.delete(win);

    const onUnload = this.controllerUnloadListeners.get(win);
    if (onUnload) {
      this.controllerUnloadListeners.delete(win);
      try {
        win.removeEventListener("unload", onUnload);
      } catch (_e) {
        // Window might be already gone
      }
    }

    try {
      // deno-lint-ignore no-explicit-any
      delete (win as any).__keyboardShortcutControllerAttached;
    } catch (_e) {
      // Window might be already gone
    }
  }

  private destroyAllControllers(): void {
    for (const win of [...this.controllers.keys()]) {
      this.detachController(win);
    }
  }

  private initialize(): void {
    this.lastConfigString = JSON.stringify(getConfig());
    if (isEnabled()) {
      this.attachToWindow(this.targetWindow);
    }
  }

  public isEnabled(): boolean {
    return isEnabled();
  }

  public setEnabled(value: boolean): void {
    setEnabled(value);

    if (value) {
      this.attachToWindow(this.targetWindow);
    } else {
      this.destroyAllControllers();
    }
  }

  public getConfig(): KeyboardShortcutConfig {
    return getConfig();
  }

  public updateConfig(newConfig: KeyboardShortcutConfig): void {
    setConfig(newConfig);

    this.destroyAllControllers();
    if (isEnabled()) {
      this.attachToWindow(this.targetWindow);
    }
  }
}

function setConfig(config: KeyboardShortcutConfig) {
  _setConfig(config);
}

function createKeyboardShortcutService() {
  return new KeyboardShortcutService();
}

export const keyboardShortcutService = createRootHMR(
  createKeyboardShortcutService,
  import.meta.hot,
);
