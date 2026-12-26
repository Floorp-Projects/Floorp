/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { launchDevPorts } from "../common/dev-port-offset.ts";
import { isValidSsbId, isValidUserContextId } from "./pwaManagerValidation.ts";

/** Launch-local dev port resolver: resolves the
 * table names to the ports this launch actually uses (offset-aware). */
const launchDevPort = launchDevPorts();

export class NRPwaManagerChild extends JSWindowActorChild {
  actorCreated() {
    console.debug("NRPwaManagerChild created!");
    const window = this.contentWindow;
    if (!window) return;
    if (
      launchDevPort.isTrustedPort(window?.location.port, ["settings"]) ||
      window?.location.href.startsWith("chrome://") ||
      window?.location.href.startsWith("about:")
    ) {
      console.debug(
        `NRPwaManager ${
          launchDevPort.portString("settings")
        } ! or Chrome Page!`,
      );

      // sendQuery promises are privileged objects. Return a promise created in
      // the content compartment so settings code can await it across XPConnect.
      const errorMessage = (error: unknown): string => {
        try {
          if (error instanceof Error) return error.message;
          return typeof error === "undefined" ? "Unknown error" : String(error);
        } catch {
          return "Unknown error";
        }
      };
      const exportAsync = (
        name: string,
        fn: (...args: unknown[]) => Promise<unknown>,
      ) => {
        Cu.exportFunction(
          (...argsWrapped: unknown[]) => {
            return new window.Promise(
              (
                resolve: (value: unknown) => void,
                reject: (reason?: unknown) => void,
              ) => {
                try {
                  Promise.resolve(fn(...argsWrapped)).then(
                    resolve,
                    (error: unknown) => reject(errorMessage(error)),
                  );
                } catch (error) {
                  reject(errorMessage(error));
                }
              },
            );
          },
          window,
          { defineAs: name },
        );
      };

      Cu.exportFunction(this.NRGetInstalledApps.bind(this), window, {
        defineAs: "NRGetInstalledApps",
      });
      exportAsync("NRRenameSsb", (id: unknown, newName: unknown) => {
        if (typeof id !== "string" || typeof newName !== "string") {
          return Promise.reject("invalid-arguments");
        }
        return this.NRRenameSsb(id, newName);
      });
      exportAsync("NRUninstallSsb", (id: unknown) => {
        if (typeof id !== "string") {
          return Promise.reject("invalid-arguments");
        }
        return this.NRUninstallSsb(id);
      });

      // Only export container functions when the experiment is enabled
      try {
        const { PwaContainerExperiment } = ChromeUtils.importESModule(
          "resource://noraneko/modules/pwa/PwaContainerExperiment.sys.mjs",
        );
        if (PwaContainerExperiment.isEnabled()) {
          Cu.exportFunction(this.NRGetContainers.bind(this), window, {
            defineAs: "NRGetContainers",
          });
          exportAsync(
            "NRSetSsbContainer",
            (id: unknown, userContextId: unknown) => {
              if (!isValidSsbId(id) || !isValidUserContextId(userContextId)) {
                return Promise.reject("invalid-arguments");
              }
              return this.NRSetSsbContainer(id, userContextId);
            },
          );
        }
      } catch (error) {
        console.error(
          "[NRPwaManagerChild] Failed to check container experiment:",
          error,
        );
      }
    }
  }
  NRGetInstalledApps(
    // deno-lint-ignore no-explicit-any
    callback: (installedApps: Record<string, any>) => void = () => {},
  ) {
    // deno-lint-ignore no-explicit-any
    const promise = new Promise<Record<string, any>>((resolve, _reject) => {
      this.resolveGetInstalledApps = resolve;
    });
    this.sendAsyncMessage("PwaManager:GetInstalledApps");
    promise.then((installedApps) => callback(installedApps));
  }

  NRRenameSsb(id: string, newName: string) {
    return this.sendQuery("PwaManager:RenameSsb", { id, newName });
  }

  NRUninstallSsb(id: string) {
    return this.sendQuery("PwaManager:UninstallSsb", { id });
  }

  NRGetContainers(callback: (containersJson: string) => void = () => {}) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveGetContainers = resolve;
    });
    this.sendAsyncMessage("PwaManager:GetContainers");
    promise.then((containersJson) => callback(containersJson));
  }

  NRSetSsbContainer(id: string, userContextId: number) {
    return this.sendQuery("PwaManager:SetContainer", { id, userContextId });
  }

  resolveGetInstalledApps: // deno-lint-ignore no-explicit-any
    ((installedApps: Record<string, any>) => void) | null = null;
  resolveRenameSsb: ((id: string, newName: string) => void) | null = null;
  resolveUninstallSsb: ((id: string) => void) | null = null;
  resolveGetContainers: ((containersJson: string) => void) | null = null;
  // deno-lint-ignore require-await
  async receiveMessage(message: ReceiveMessageArgument) {
    switch (message.name) {
      case "PwaManager:GetInstalledApps": {
        this.resolveGetInstalledApps?.(message.data);
        this.resolveGetInstalledApps = null;
        break;
      }
      case "PwaManager:RenameSsb": {
        this.resolveRenameSsb?.(
          message.data.wrappedJSObject.id,
          message.data.wrappedJSObject.newName,
        );
        this.resolveRenameSsb = null;
        break;
      }
      case "PwaManager:UninstallSsb": {
        this.resolveUninstallSsb?.(message.data.wrappedJSObject.id);
        this.resolveUninstallSsb = null;
        break;
      }
      case "PwaManager:GetContainers": {
        this.resolveGetContainers?.(message.data);
        this.resolveGetContainers = null;
        break;
      }
    }
  }
  handleEvent(_event: Event): void {
    // No-op
  }
}
