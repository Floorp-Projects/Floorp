import type { ReactNode } from "react";
import styles from "./visual-choice-card.module.css";

type VisualChoiceCardProps = {
  control: ReactNode;
  illustration: ReactNode;
  children: ReactNode;
  selectionIndicator?: ReactNode;
  selected?: boolean;
  className?: string;
};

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
      className={[styles.card, className].filter(Boolean).join(" ")}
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
