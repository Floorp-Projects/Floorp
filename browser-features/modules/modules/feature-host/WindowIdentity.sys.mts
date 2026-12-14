// SPDX-License-Identifier: MPL-2.0

const identityKey = Symbol.for("floorp.featureHub.windowIdentityMap");
type IdentityGlobal = typeof globalThis & { [key: symbol]: unknown };
const identityGlobal = globalThis as IdentityGlobal;
let identities = identityGlobal[identityKey] as
  | WeakMap<Document, string>
  | undefined;
if (!identities) {
  identities = new WeakMap<Document, string>();
  Object.defineProperty(identityGlobal, identityKey, { value: identities });
}

const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);

export function getFeatureWindowIdentity(window: Window): string {
  // A browser chrome reload preserves the WindowProxy. The new UI must
  // pass admission again before it can receive any per-window effect.
  const document = window.document;
  let identity = identities!.get(document);
  if (!identity) {
    identity = Services.uuid.generateUUID().toString();
    identities!.set(document, identity);
  }
  return identity;
}

function isWebPanelWindow(window: Window): boolean {
  if (
    (window as Window & { floorpWebPanelWindow?: boolean }).floorpWebPanelWindow
  ) return true;
  try {
    return new URL(window.location.href).searchParams.has("floorpWebPanelId");
  } catch {
    return true;
  }
}

function matchesBrowserWindow(
  window: Window,
  requireToolbar: boolean,
  closing?: Document,
): boolean {
  try {
    if (closing ? window.closed !== true : window.closed) return false;
    const document = window.document;
    if (closing && closing !== document) return false;
    return document?.documentElement?.getAttribute("windowtype") ===
        "navigator:browser" &&
      PrivateBrowsingUtils.isWindowPrivate(window) === false &&
      !isWebPanelWindow(window) &&
      (!requireToolbar || window.toolbar?.visible === true) &&
      (closing ? window.closed === true : !window.closed) &&
      window.document === document;
  } catch {
    // A closing document may lose its docshell before domwindowclosed.
    // Skip it without interrupting admission of the other windows.
    return false;
  }
}

// Only the final withdrawal from a document identified by domwindowclosed
// may outlive window.closed. This never qualifies a window for admission.
export function isClosingFeatureDocument(window: Window, document: Document) {
  return matchesBrowserWindow(window, false, document);
}

export function isCandidateFeatureWindow(window: Window): boolean {
  return matchesBrowserWindow(window, false);
}

export function isEligibleFeatureWindow(window: Window): boolean {
  return matchesBrowserWindow(window, true);
}

export function isEligibleM0MainWindowForTests(
  windowType: string | null,
  toolbarVisible: boolean,
  isPrivate: boolean,
  isWebPanel: boolean,
): boolean {
  return windowType === "navigator:browser" && toolbarVisible && !isPrivate &&
    !isWebPanel;
}
