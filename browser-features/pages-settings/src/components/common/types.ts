import type { ReactNode } from "react";
import type { SeekbarProps as LegacySeekbarProps } from "../../../../../libs/ui/types.ts";

export interface SeekbarProps extends Omit<LegacySeekbarProps, "onChange"> {
  onValueChange?: (value: number) => void;
}

export interface VisualChoiceCardProps {
  control: ReactNode;
  illustration: ReactNode;
  children: ReactNode;
  selectionIndicator?: ReactNode;
  selected?: boolean;
  className?: string;
}
