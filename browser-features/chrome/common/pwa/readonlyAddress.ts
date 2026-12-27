// SPDX-License-Identifier: MPL-2.0

function selectForCopy(this: HTMLInputElement): void {
  // Leave an intentional partial selection available to the native Copy command.
  if (
    this.readOnly && this.value && this.selectionStart === this.selectionEnd
  ) {
    this.select();
  }
}

export function configurePwaAddress(input: HTMLInputElement): void {
  input.readOnly = true;
  input.setAttribute("aria-readonly", "true");
  // Capture before the native context menu computes its enabled commands.
  input.addEventListener("contextmenu", selectForCopy, true);
}
