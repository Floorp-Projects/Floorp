// SPDX-License-Identifier: MPL-2.0

export function isPanelSidebarVisibilitySuppressed(): boolean {
  const root = document.documentElement;
  const hiddenChrome = root.getAttribute("chromehidden")?.split(/\s+/) ?? [];
  return root.hasAttribute("inDOMFullscreen") ||
    (root.hasAttribute("inFullscreen") &&
      !root.hasAttribute("macOSNativeFullscreen")) ||
    root.hasAttribute("invisibleBMS") ||
    hiddenChrome.some((part) =>
      ["toolbar", "directories", "extrachrome"].includes(part)
    ) ||
    document.getElementById("browser")?.hasAttribute("data-is-child") === true;
}
