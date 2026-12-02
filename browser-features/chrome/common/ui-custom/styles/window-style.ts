// SPDX-License-Identifier: MPL-2.0

const references = new WeakMap<Element, number>();

/** Release only styles installed by these window components, after the last owner. */
export function acquireWindowStyle(
  doc: Document,
  id: string,
  css: string,
): () => void {
  let style = doc.getElementById(id);
  if (style && !references.has(style)) return () => {};
  if (!style) {
    if (!doc.head) return () => {};
    style = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    style.id = id;
    style.textContent = css;
    doc.head.appendChild(style);
  }

  references.set(style, (references.get(style) ?? 0) + 1);
  let released = false;
  return () => {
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
}
