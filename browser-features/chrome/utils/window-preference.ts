// SPDX-License-Identifier: MPL-2.0

// Services.prefs outlives browser windows. Bind each registration to its
// original document, including views without a Solid owner.
export function observeWindowPreference(
  owner: EventTarget & { readonly closed: boolean; readonly document: object },
  prefs: {
    addObserver(name: string, observer: () => void): void;
    removeObserver(name: string, observer: () => void): void;
  },
  name: string,
  update: () => void,
): () => void {
  if (owner.closed) return () => {};
  const doc = owner.document;
  let retired = false;
  let attached = false;
  const current = () => !retired && !owner.closed && owner.document === doc;
  function notify() {
    if (current()) update();
    else dispose();
  }
  function unload(event: Event) {
    if (event.target === doc || event.target === owner) dispose();
  }
  function dispose() {
    try {
      if (!retired) {
        retired = true;
        owner.removeEventListener("unload", unload);
      }
    } finally {
      if (attached) {
        attached = false;
        prefs.removeObserver(name, notify);
      }
    }
  }
  owner.addEventListener("unload", unload);
  try {
    if (current()) {
      try {
        prefs.addObserver(name, notify);
      } finally {
        // A reentrant unload or a failure after registration must still
        // allow this exact observer to be removed when addObserver returns.
        attached = true;
      }
    }
  } catch (error) {
    dispose();
    throw error;
  }
  if (!current()) dispose();
  return dispose;
}
