// SPDX-License-Identifier: MPL-2.0

import { onCleanup } from "solid-js";

const references = new WeakMap<Element, number>();

/** Release only styles installed by these window components, after the last owner. */
export function acquireWindowStyle(
  doc: Document,
  id: string,
  css: string,
): () => void {
  let style = doc.getElementById(id);
  if (style && !references.has(style)) return () => {};
  const head = style ? null : doc.head;
  if (!style) {
    if (!head) return () => {};
    style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    style.id = id;
    style.textContent = css;
  }

  // A second owner can acquire the same element from inside appendChild.
  // Reserve our reference before the element becomes visible by ID.
  references.set(style, (references.get(style) ?? 0) + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const remaining = references.get(style)! - 1;
    if (remaining > 0) {
      references.set(style, remaining);
    } else {
      references.delete(style);
      style.remove();
    }
  };
  try {
    head?.appendChild(style);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** Tie a style to the current effect even if insertion disposes its root. */
export function installWindowStyle(doc: Document, id: string, css: string) {
  let retired = false;
  let release: (() => void) | undefined;
  function stop() {
    retired = true;
    const detach = release;
    release = undefined;
    detach?.();
  }
  onCleanup(stop);
  release = acquireWindowStyle(doc, id, css);
  if (retired) stop();
}
