/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ordinaryWorkspaceWindow } from "./window-scope.ts";
import {
  type Accessor,
  createEffect,
  createSignal,
  onCleanup,
  type Setter,
} from "solid-js";
import {
  type TWorkspacesServicesConfigs,
  zWorkspacesServicesConfigs,
} from "../utils/type.js";
import { oldObjectConfigs } from "./old-config.ts";
import { createRootHMR } from "@nora/solid-xul";
import { createWorkspacePreference } from "./preference.ts";
import {
  WORKSPACE_ENABLED_PREF_NAME,
  WORKSPACED_CONFIG_PREF_NAME,
} from "../utils/workspaces-static-names.js";
import { isRight } from "fp-ts/Either";

function createEnabled(): [Accessor<boolean>, Setter<boolean>] {
  if (!ordinaryWorkspaceWindow(window)) return createSignal(false);
  const [enabled, setEnabled] = createSignal(
    Services.prefs.getBoolPref(WORKSPACE_ENABLED_PREF_NAME, true),
  );
  createEffect(() => {
    Services.prefs.setBoolPref(WORKSPACE_ENABLED_PREF_NAME, enabled());
  });

  const observer = () =>
    setEnabled(Services.prefs.getBoolPref(WORKSPACE_ENABLED_PREF_NAME));
  Services.prefs.addObserver(WORKSPACE_ENABLED_PREF_NAME, observer);
  onCleanup(() => {
    Services.prefs.removeObserver(WORKSPACE_ENABLED_PREF_NAME, observer);
  });
  return [enabled, setEnabled];
}

/** enable/disable workspaces */
export const [enabled, setEnabled] = createRootHMR(
  createEnabled,
  import.meta.hot,
);

export function createConfig() {
  return createWorkspacePreference<TWorkspacesServicesConfigs>(
    WORKSPACED_CONFIG_PREF_NAME,
    { ...oldObjectConfigs },
    (input) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return null;
      }
      const result = zWorkspacesServicesConfigs.decode({
        ...oldObjectConfigs,
        ...input,
      });
      return isRight(result) ? result.right : null;
    },
  );
}

export const [configStore, setConfigStore, workspaceConfigReady] =
  createRootHMR(
    createConfig,
    import.meta.hot,
  );
