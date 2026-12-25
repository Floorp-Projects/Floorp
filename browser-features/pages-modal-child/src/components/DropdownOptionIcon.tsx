// SPDX-License-Identifier: MPL-2.0

import { useEffect, useMemo, useRef } from "react";
import { dropdownIconPng } from "../dropdownIcon.ts";

const displaySize = 16;
const className = "w-4 h-4 mr-2 shrink-0";

export function DropdownOptionIcon({ icon }: { icon: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const png = useMemo(() => dropdownIconPng(icon), [icon]);

  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context || !png) return;
    context.clearRect(0, 0, displaySize, displaySize);

    // Sidebar ImageData arrives as an encoded PNG. Decode the bytes directly
    // without adding a data URL to the privileged document's image policy.
    let cancelled = false;
    void createImageBitmap(png).then((bitmap) => {
      try {
        if (!cancelled) {
          const scale = displaySize / Math.max(bitmap.width, bitmap.height);
          const width = bitmap.width * scale;
          const height = bitmap.height * scale;
          context.drawImage(
            bitmap,
            (displaySize - width) / 2,
            (displaySize - height) / 2,
            width,
            height,
          );
        }
      } finally {
        bitmap.close();
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [png]);

  if (png) {
    return (
      <canvas
        ref={canvas}
        width={displaySize}
        height={displaySize}
        className={className}
        aria-hidden="true"
      />
    );
  }

  return /^(chrome|moz-icon):/i.test(icon)
    ? <img src={icon} className={className} alt="" />
    : null;
}
