import type { SectionProps } from "./types.ts";
import type { HTMLAttributes } from "react";
import styles from "./controls.module.css";

export function Card({ className = "", ...props }: SectionProps) {
  return <div className={`${styles.section} ${className}`} {...props} />;
}
export function CardHeader({ className = "", ...props }: SectionProps) {
  return <div className={`${styles.sectionHeader} ${className}`} {...props} />;
}
/**
 * Renders a section card title with a configurable heading level.
 *
 * @param props Standard heading attributes plus an optional heading element override.
 * @returns The card title heading element.
 */
export function CardTitle(
  { className = "", as: Component = "h2", ...props }:
    & HTMLAttributes<HTMLHeadingElement>
    & { as?: "h1" | "h2" | "h3" | "h4" },
) {
  return (
    <Component className={`${styles.sectionTitle} ${className}`} {...props} />
  );
}
export function CardDescription(
  { className = "", ...props }: HTMLAttributes<HTMLParagraphElement>,
) {
  return (
    <p className={`${styles.sectionDescription} ${className}`} {...props} />
  );
}
export function CardContent({ className = "", ...props }: SectionProps) {
  return <div className={`${styles.sectionContent} ${className}`} {...props} />;
}
export function CardFooter({ className = "", ...props }: SectionProps) {
  return <div className={`${styles.sectionFooter} ${className}`} {...props} />;
}
