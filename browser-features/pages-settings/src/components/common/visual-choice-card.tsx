// SPDX-License-Identifier: MPL-2.0
import type { VisualChoiceCardProps } from "./types.ts";
import styles from "./visual-choice-card.module.css";

/**
 * Selectable card whose entire surface activates a single labelable control.
 *
 * The `control` slot must contain exactly one labelable form control. Do not
 * place other interactive elements in the illustration or content areas;
 * nested interactive content conflicts with the card-wide label behavior.
 */
export function VisualChoiceCard({
  control,
  illustration,
  children,
  selectionIndicator,
  selected = false,
  className,
}: VisualChoiceCardProps) {
  return (
    <label
      className={[
        styles.card,
        "relative flex flex-col justify-end min-w-0 cursor-pointer",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-selected={selected}
    >
      <span className={styles.control}>{control}</span>
      <span className={styles.illustrationFrame}>{illustration}</span>
      <span className={styles.label}>
        <span className={styles.content}>{children}</span>
        {selectionIndicator !== undefined && (
          <span className={styles.indicator} aria-hidden="true">
            {selected ? selectionIndicator : null}
          </span>
        )}
      </span>
    </label>
  );
}
