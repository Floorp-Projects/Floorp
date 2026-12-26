// SPDX-License-Identifier: MPL-2.0

const GENERIC_ACCESS_KEY_FALLBACKS = [
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."0123456789",
];

/** Keep the localized workspace key clear of the visible native tab commands. */
export function getWorkspaceMenuAccessKey(
  menu: Element,
  preferredAccessKey: string,
  fallbackAccessKeys: string[] = ["K", "W", "F"],
): string {
  const usedKeys = new Set<string>();
  for (const sibling of menu.parentElement?.children ?? []) {
    if (
      sibling === menu ||
      (sibling.localName !== "menu" && sibling.localName !== "menuitem")
    ) {
      continue;
    }
    const style = menu.ownerDocument.defaultView?.getComputedStyle(sibling);
    if (
      sibling.getAttribute("hidden") === "true" ||
      sibling.getAttribute("collapsed") === "true" ||
      style?.display === "none" ||
      style?.visibility === "hidden" ||
      style?.visibility === "collapse"
    ) {
      continue;
    }
    const key = sibling.getAttribute("accesskey");
    if (key) {
      usedKeys.add(key.toLowerCase());
    }
  }

  // Source-language fallbacks also cover locales awaiting a Crowdin update.
  // Native context-menu tests treat a visible item without any access key as a
  // failure, so keep scanning printable alphanumeric keys after the preferred
  // list instead of dropping the key in extension-populated menus.
  return [preferredAccessKey.trim(), ...fallbackAccessKeys].find((key) =>
    Array.from(key).length === 1 && !usedKeys.has(key.toLowerCase())
  ) ?? GENERIC_ACCESS_KEY_FALLBACKS.find((key) => !usedKeys.has(key)) ?? "";
}

/** Observe direct sibling changes that can invalidate a menu row's access key. */
export function observeMenuAccessKeySiblingChanges(
  menu: Element,
  update: () => void,
): MutationObserver | null {
  const popup = menu.parentElement;
  if (!popup) return null;

  const isMenuRow = (node: Node): boolean =>
    node.nodeType === Node.ELEMENT_NODE &&
    ["menu", "menuitem"].includes((node as Element).localName);
  const observer = new MutationObserver((records) => {
    const relevant = records.some((record) => {
      if (record.type === "childList") {
        return record.target === popup &&
          [
            ...Array.from(record.addedNodes),
            ...Array.from(record.removedNodes),
          ].some((node) => node !== null && isMenuRow(node));
      }
      return record.target !== menu &&
        record.target.nodeType === Node.ELEMENT_NODE &&
        (record.target as Element).parentElement === popup &&
        ["accesskey", "hidden", "collapsed", "style", "class"].includes(
          record.attributeName ?? "",
        );
    });
    if (relevant) update();
  });
  observer.observe(popup, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["accesskey", "hidden", "collapsed", "style", "class"],
  });
  return observer;
}
