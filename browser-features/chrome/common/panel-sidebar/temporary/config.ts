// SPDX-License-Identifier: MPL-2.0

import { createSignal, onCleanup } from "solid-js";
import { createRootHMR } from "@nora/solid-xul";
import {
  defaultTemporaryWebPanelConfig,
  parseTemporaryWebPanelConfig,
  serializeTemporaryWebPanelConfig,
  TEMPORARY_WEB_PANEL_PREF_NAME,
  type TemporaryWebPanelConfig,
} from "#modules/common/temporary-web-panel-types.ts";

function readTemporaryWebPanelConfig(): TemporaryWebPanelConfig {
  const raw = Services.prefs.getStringPref(TEMPORARY_WEB_PANEL_PREF_NAME, "");
  return parseTemporaryWebPanelConfig(raw) ?? defaultTemporaryWebPanelConfig;
}

function createTemporaryWebPanelConfig() {
  const [config, setConfig] = createSignal<TemporaryWebPanelConfig>(
    readTemporaryWebPanelConfig(),
  );
  const observer = () => setConfig(readTemporaryWebPanelConfig());
  Services.prefs.addObserver(TEMPORARY_WEB_PANEL_PREF_NAME, observer);
  onCleanup(() => {
    Services.prefs.removeObserver(TEMPORARY_WEB_PANEL_PREF_NAME, observer);
  });
  return [config, setConfig] as const;
}

export const [temporaryWebPanelConfig, setTemporaryWebPanelConfigSignal] =
  createRootHMR(createTemporaryWebPanelConfig, import.meta.hot);

export function saveTemporaryWebPanelConfig(
  config: TemporaryWebPanelConfig,
): void {
  Services.prefs.setStringPref(
    TEMPORARY_WEB_PANEL_PREF_NAME,
    serializeTemporaryWebPanelConfig(config),
  );
  setTemporaryWebPanelConfigSignal(config);
}
