// SPDX-License-Identifier: MPL-2.0

interface PreferenceObservers {
  addObserver(domain: string, observer: nsIObserver): void;
  removeObserver(domain: string, observer: nsIObserver): void;
}

/** Subscribe to panel data changes and remove the profile observer on teardown. */
export function observePanelData(
  prefs: PreferenceObservers,
  preference: string,
  callback: () => void,
): () => void {
  const observer: nsIObserver = { observe: callback };
  prefs.addObserver(preference, observer);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    prefs.removeObserver(preference, observer);
  };
}
