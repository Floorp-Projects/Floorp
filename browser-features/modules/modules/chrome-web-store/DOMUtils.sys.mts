/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const FLOORP_ADD_EXTENSION_BUTTON_ID = "floorp-add-extension-btn";
const FLOORP_EXTENSION_ID_ATTRIBUTE = "data-floorp-cws-extension-id";

export type ElementVisibilityCheck = (element: Element) => boolean;

export type FloorpControlPlacement = {
  header: Element;
  control: HTMLElement;
  created: boolean;
};

export type ExtensionHeaderSnapshot = {
  header: Element;
  heading: Element;
  headingText: string;
};

/**
 * Find the visible extension header in a Chrome Web Store detail page.
 *
 * The header is identified only by main + section + h1 structure. Native store
 * actions are deliberately ignored because their presence, order and visibility
 * have changed independently of the header.
 */
export function captureExtensionHeaderSnapshot(
  root: ParentNode,
  isVisible: ElementVisibilityCheck,
): ExtensionHeaderSnapshot | null {
  const headings = root.querySelectorAll("main h1");
  for (const heading of headings) {
    if (!isVisible(heading)) continue;

    const header = heading.closest("section");
    if (!header || !header.closest("main") || !isVisible(header)) {
      continue;
    }

    return {
      header,
      heading,
      headingText: heading.textContent?.trim() ?? "",
    };
  }

  return null;
}

export function findExtensionHeader(
  root: ParentNode,
  isVisible: ElementVisibilityCheck,
): Element | null {
  return captureExtensionHeaderSnapshot(root, isVisible)?.header ?? null;
}

export function hasExtensionHeaderChanged(
  root: ParentNode,
  snapshot: ExtensionHeaderSnapshot,
  isVisible: ElementVisibilityCheck,
): boolean {
  const current = captureExtensionHeaderSnapshot(root, isVisible);
  if (!current) {
    return false;
  }

  return current.header !== snapshot.header ||
    current.heading !== snapshot.heading ||
    current.headingText !== snapshot.headingText;
}

function getFloorpControls(root: ParentNode): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(`#${FLOORP_ADD_EXTENSION_BUTTON_ID}`),
  );
}

/**
 * Remove every Floorp control, including stale duplicates left by a redraw or
 * by navigation before a cleanup pass had a chance to run.
 */
export function removeFloorpControls(root: ParentNode): void {
  for (const control of getFloorpControls(root)) {
    control.remove();
  }
}

/**
 * Place or reconcile the Floorp control in the current extension header.
 *
 * Returns null when there is no visible header. In that case no fallback target
 * is used. Existing controls outside the selected header, hidden controls,
 * duplicates and controls tagged with another extension ID are removed so a
 * redraw or SPA navigation cannot leave more than one control behind. A
 * retained control is moved into direct header-child position when needed.
 */
export function placeFloorpControlInExtensionHeader(
  root: ParentNode,
  extensionId: string,
  isVisible: ElementVisibilityCheck,
  createControl: () => HTMLElement,
): FloorpControlPlacement | null {
  const header = findExtensionHeader(root, isVisible);
  if (!header) {
    removeFloorpControls(root);
    return null;
  }

  let retainedControl: HTMLElement | null = null;
  for (const control of getFloorpControls(root)) {
    const isCurrentControl = header.contains(control) &&
      isVisible(control) &&
      control.getAttribute(FLOORP_EXTENSION_ID_ATTRIBUTE) === extensionId;

    if (!retainedControl && isCurrentControl) {
      retainedControl = control;
    } else {
      control.remove();
    }
  }

  if (retainedControl) {
    if (retainedControl.parentElement !== header) {
      header.appendChild(retainedControl);
    }
    return { header, control: retainedControl, created: false };
  }

  const control = createControl();
  control.id = FLOORP_ADD_EXTENSION_BUTTON_ID;
  control.setAttribute(FLOORP_EXTENSION_ID_ATTRIBUTE, extensionId);
  header.appendChild(control);

  return { header, control, created: true };
}
