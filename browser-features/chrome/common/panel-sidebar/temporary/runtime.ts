// SPDX-License-Identifier: MPL-2.0

type TemporaryWebPanelRegistryModule =
  typeof import("#modules/modules/panel-sidebar/TemporaryWebPanelRegistry.sys.mts");

export function getTemporaryWebPanelRegistry(): TemporaryWebPanelRegistryModule[
  "TemporaryWebPanelRegistry"
] {
  return (ChromeUtils.importESModule(
    "resource://noraneko/modules/panel-sidebar/TemporaryWebPanelRegistry.sys.mjs",
  ) as TemporaryWebPanelRegistryModule).TemporaryWebPanelRegistry;
}
