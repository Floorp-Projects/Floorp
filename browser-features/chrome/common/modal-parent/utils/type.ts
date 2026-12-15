export interface TFormOption {
  label: string;
  value: string;
  icon?: string;
  keywords?: string[];
}

export interface TFormItem {
  type:
    | "text"
    | "number"
    | "textarea"
    | "select"
    | "dropdown"
    | "workspace-icon-picker"
    | "checkbox"
    | "radio"
    | "url";
  id: string;
  label?: string;
  value?: string | number;
  displayValue?: string;
  required?: boolean;
  disabled?: boolean;
  classList?: string;
  placeholder?: string;
  rows?: number;
  maxLength?: number;
  options?: TFormOption[];
  when?: {
    id: string;
    value: string | string[];
  };
  onInput?: (value: string) => string;
}

export interface TForm {
  forms: TFormItem[];
  title: string;
  submitLabel?: string;
  cancelLabel?: string;
}

export interface TFormResult {
  [key: string]: string | number;
}

export const MODAL_TERMINAL_REASONS = [
  "submit",
  "cancel",
  "escape",
  "backdrop",
  "hide",
  "replacement",
  "timeout",
  "dead",
  "actor-error",
  "remove",
] as const;

export type ModalTerminalReason = typeof MODAL_TERMINAL_REASONS[number];

// Only the parent observes the caller lifetime. Never send a signal to the actor.
export interface ModalOptions {
  width: number;
  height: number;
  signal?: AbortSignal;
  // Chrome-only ownership during admission, never part of the child request.
  editor?: {
    id: "workspaces" | "panel-sidebar";
    onConflict?: () => void;
  };
}

export interface ModalRequestIdentity {
  requestId: string;
  epoch: number;
}

export interface ModalShowRequest extends ModalRequestIdentity {
  form: TForm;
}

export interface ModalCancelRequest extends ModalRequestIdentity {
  reason: ModalTerminalReason;
}

export interface ModalResultEnvelope extends ModalRequestIdentity {
  reason: ModalTerminalReason;
  result: TFormResult | null;
}
