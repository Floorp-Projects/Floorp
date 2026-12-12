// SPDX-License-Identifier: MPL-2.0

import { FLOORP_CONTEXT_HIDDEN_ATTRIBUTE } from "../../context-menu/style.ts";

const GENERIC_ACCESS_KEY_FALLBACKS = [
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."0123456789",
];

interface ElementWithVisibilityProperties extends Element {
  hidden?: boolean;
  collapsed?: boolean;
}

function hasBooleanElementState(
  element: ElementWithVisibilityProperties,
  property: "hidden" | "collapsed",
): boolean {
  return element[property] === true ||
    (element.hasAttribute(property) &&
      element.getAttribute(property) !== "false");
}

export function isMenuHiddenForAccessKey(menu: Element): boolean {
  const element = menu as ElementWithVisibilityProperties;
  if (
    hasBooleanElementState(element, "hidden") ||
    hasBooleanElementState(element, "collapsed") ||
    element.hasAttribute(FLOORP_CONTEXT_HIDDEN_ATTRIBUTE)
  ) {
    return true;
  }
  const style = menu.ownerDocument.defaultView?.getComputedStyle(menu);
  return style?.display === "none" ||
    style?.visibility === "hidden" ||
    style?.visibility === "collapse";
}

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
      (sibling.localName !== "menu" && sibling.localName !== "menuitem") ||
      isMenuHiddenForAccessKey(sibling)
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

/** Reconcile a visible row's key without doing meaningless work for hidden rows. */
export function updateMenuAccessKey(
  menu: Element,
  preferredAccessKey: string,
  fallbackAccessKeys?: string[],
): void {
  if (isMenuHiddenForAccessKey(menu)) return;
  const accessKey = getWorkspaceMenuAccessKey(
    menu,
    preferredAccessKey,
    fallbackAccessKeys,
  );
  if (accessKey) {
    if (menu.getAttribute("accesskey") !== accessKey) {
      menu.setAttribute("accesskey", accessKey);
    }
  } else if (menu.hasAttribute("accesskey")) {
    menu.removeAttribute("accesskey");
  }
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
