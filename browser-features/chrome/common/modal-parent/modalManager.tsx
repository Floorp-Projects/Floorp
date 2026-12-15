/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getModalActor } from "./modalBrowser.ts";
import { onCleanup } from "solid-js";
import {
  type ModalSize,
  modalSize,
  setModalSize,
  setModalVisible,
} from "./data/data.ts";
import type {
  ModalCancelRequest,
  ModalOptions,
  ModalRequestIdentity,
  ModalResultEnvelope,
  ModalShowRequest,
  ModalTerminalReason,
  TForm,
  TFormResult,
} from "./utils/type.ts";
import { MODAL_TERMINAL_REASONS } from "./utils/type.ts";

export interface ModalActorLike {
  sendQuery(message: string, data: unknown): Promise<unknown>;
}

interface FocusableElement {
  focus(): void;
}

type TimerHandle = number | ReturnType<typeof globalThis.setTimeout>;

export interface ModalManagerEnvironment {
  getContainer(): FocusableElement | null;
  getActor(
    signal: AbortSignal,
  ): ModalActorLike | null | Promise<ModalActorLike | null>;
  getSize(): ModalSize;
  setVisible(visible: boolean): void;
  setSize(size: ModalSize): void;
  focusWindow(): void;
  notifyHidden(): void;
  addKeydownListener(listener: (event: KeyboardEvent) => void): void;
  removeKeydownListener(listener: (event: KeyboardEvent) => void): void;
  setTimer(callback: () => void, delayMs: number): TimerHandle;
  clearTimer(handle: TimerHandle): void;
  createRequestId(epoch: number): string;
}

export const MODAL_WATCHDOG_DELAY_MS = 8_000;
export const MODAL_PING_TIMEOUT_MS = 3_000;

type ModalProbeResult = "alive" | "dead" | "actor-error" | "timeout";

interface ModalPingResponse extends ModalRequestIdentity {
  ready: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesIdentity(
  expected: ModalRequestIdentity,
  actual: unknown,
): actual is ModalRequestIdentity & Record<string, unknown> {
  return isRecord(actual) &&
    actual.requestId === expected.requestId &&
    actual.epoch === expected.epoch;
}

function isTerminalReason(value: unknown): value is ModalTerminalReason {
  return typeof value === "string" &&
    (MODAL_TERMINAL_REASONS as readonly string[]).includes(value);
}

function isResultEnvelope(
  expected: ModalRequestIdentity,
  value: unknown,
): value is ModalResultEnvelope {
  if (!matchesIdentity(expected, value) || !isTerminalReason(value.reason)) {
    return false;
  }

  if (value.reason !== "submit") {
    return value.result === null;
  }

  return isRecord(value.result) &&
    Object.values(value.result).every((entry) =>
      typeof entry === "string" || typeof entry === "number"
    );
}

function isPingResponse(
  expected: ModalRequestIdentity,
  value: unknown,
): value is ModalPingResponse {
  return matchesIdentity(expected, value) && typeof value.ready === "boolean";
}

function defaultEnvironment(): ModalManagerEnvironment {
  return {
    getContainer: () =>
      document?.getElementById("modal-parent-container") as
        | (HTMLElement & FocusableElement)
        | null,
    getActor: getModalActor,
    getSize: modalSize,
    setVisible: setModalVisible,
    setSize: (size) => setModalSize(size),
    // A delayed reply or a local Feature stop can dismiss a background
    // editor. Restore focus only within the still-active chrome window.
    focusWindow: () => {
      if (!window.closed && Services.focus.activeWindow === window) {
        globalThis.focus();
      }
    },
    notifyHidden: () => {
      try {
        Services.obs.notifyObservers({}, "nora:modal:hide", "");
      } catch {
        // Compatibility notification is best-effort and never owns cleanup.
      }
    },
    addKeydownListener: (listener) =>
      globalThis.addEventListener("keydown", listener),
    removeKeydownListener: (listener) =>
      globalThis.removeEventListener("keydown", listener),
    setTimer: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimer: (handle) => globalThis.clearTimeout(handle),
    createRequestId: (epoch) => {
      if (typeof globalThis.crypto?.randomUUID === "function") {
        return globalThis.crypto.randomUUID();
      }
      return `nora-modal-${Date.now()}-${epoch}`;
    },
  };
}

function clearDeadline(
  timers: Pick<ModalManagerEnvironment, "clearTimer">,
  handle: TimerHandle,
): void {
  try {
    timers.clearTimer(handle);
  } catch {
    // A closing window may no longer accept timer operations. The callback
    // is also guarded by request identity or the probe's finished flag.
  }
}

export function probeModalChildAlive(
  actor: ModalActorLike,
  identity: ModalRequestIdentity,
  pingTimeoutMs: number = MODAL_PING_TIMEOUT_MS,
  timers: Pick<ModalManagerEnvironment, "setTimer" | "clearTimer"> =
    defaultEnvironment(),
  signal?: AbortSignal,
): Promise<ModalProbeResult> {
  return new Promise((resolve) => {
    let finished = false;
    let timeout: TimerHandle | null = null;
    const cancel = () => finish("dead");
    const finish = (result: ModalProbeResult) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", cancel);
      if (timeout !== null) clearDeadline(timers, timeout);
      resolve(result);
    };

    if (signal?.aborted) return cancel();
    try {
      timeout = timers.setTimer(() => finish("timeout"), pingTimeoutMs);
    } catch {
      return finish("actor-error");
    }
    if (finished) return clearDeadline(timers, timeout);
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });

    const request: ModalRequestIdentity = {
      requestId: identity.requestId,
      epoch: identity.epoch,
    };

    try {
      actor.sendQuery("NRChromeModal:ping", request).then(
        (response: unknown) => {
          if (!isPingResponse(identity, response)) {
            finish("dead");
            return;
          }
          finish(response.ready ? "alive" : "dead");
        },
        () => finish("actor-error"),
      );
    } catch {
      finish("actor-error");
    }
  });
}

interface PendingModal extends ModalRequestIdentity {
  editor: ModalOptions["editor"];
  actor: ModalActorLike | null;
  lifetime: AbortController;
  resolve(result: TFormResult | null): void;
  settled: boolean;
  watchdog: TimerHandle | null;
}

export class ModalManager {
  private static get targetParent(): HTMLElement | null {
    return document?.getElementById("main-window") as HTMLElement | null;
  }

  private readonly environment: ModalManagerEnvironment;
  private readonly handleKeydown: (event: KeyboardEvent) => void;
  private pending: PendingModal | null = null;
  private epoch = 0;
  private resolvingConflict = false;
  private disposed = false;

  public readonly watchdogDelayMs: number;
  public readonly pingTimeoutMs: number;

  constructor(
    environment: Partial<ModalManagerEnvironment> = {},
    timings: {
      watchdogDelayMs?: number;
      pingTimeoutMs?: number;
    } = {},
  ) {
    this.environment = { ...defaultEnvironment(), ...environment };
    this.watchdogDelayMs = timings.watchdogDelayMs ?? MODAL_WATCHDOG_DELAY_MS;
    this.pingTimeoutMs = timings.pingTimeoutMs ?? MODAL_PING_TIMEOUT_MS;
    this.handleKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.pending !== null) {
        this.hide("escape");
      }
    };
    this.environment.addKeydownListener(this.handleKeydown);
    onCleanup(() => this.dispose());
  }

  public show(
    form: TForm,
    options: ModalOptions,
  ): Promise<TFormResult | null> {
    const { signal: owner, editor: source } = options;
    const editor = source && { ...source };
    if (this.disposed || this.resolvingConflict || owner?.aborted) {
      return Promise.resolve(null);
    }

    // Different trial editors competing for an unpublished slot have no
    // preferred owner. Withdraw both before a late lookup can deliver either
    // form. A command after delivery is still an explicit editor switch.
    const prior = this.pending;
    if (
      editor && prior?.editor && !prior.actor && prior.editor.id !== editor.id
    ) {
      this.resolvingConflict = true;
      try {
        this.settleOnce(prior, "replacement", null, false, true);
        for (const participant of [prior.editor, editor]) {
          if (this.disposed) break;
          try {
            participant.onConflict?.();
          } catch {
            // Presentation failure never grants the other editor the slot.
          }
        }
      } finally {
        this.resolvingConflict = false;
      }
      return Promise.resolve(null);
    }

    // Reserve the epoch before cancellation. An abort listener or form
    // serializer may immediately issue a newer request or dispose the owner.
    const epoch = ++this.epoch;
    const replaced = this.pending;
    if (replaced) {
      this.settleOnce(replaced, "replacement", null, true, false);
    }

    // The previous overlay was deliberately left in place for a handoff.
    // If startup fails or the window closes, only this epoch can withdraw it.
    const refused = () => {
      if (this.epoch === epoch) this.hideOverlay();
      return Promise.resolve(null);
    };
    if (this.disposed || this.epoch !== epoch) return refused();
    let requestId: string;
    let container: FocusableElement | null;
    let safeForm: TForm;
    try {
      requestId = this.environment.createRequestId(epoch);
      container = this.environment.getContainer();
      if (!container || owner?.aborted) return refused();
      safeForm = JSON.parse(JSON.stringify(form)) as TForm;
    } catch {
      return refused();
    }

    if (this.disposed || this.epoch !== epoch || owner?.aborted) {
      return refused();
    }
    const identity: ModalRequestIdentity = { requestId, epoch };
    return new Promise((resolve) => {
      const pending: PendingModal = {
        ...identity,
        editor,
        actor: null,
        lifetime: new AbortController(),
        resolve,
        settled: false,
        watchdog: null,
      };
      // Lookup can start a browser, reenter show(), or never complete.
      this.pending = pending;
      const failed = () => {
        this.settleOnce(pending, "actor-error", null, true, true);
      };
      const ready = (actor: ModalActorLike | null) => {
        if (this.pending !== pending) return;
        if (!actor) return failed();
        this.clearWatchdog(pending);
        if (this.pending !== pending) return;
        try {
          this.environment.setSize({
            width: options.width,
            height: options.height,
          });
          if (this.pending !== pending) return;
          this.environment.setVisible(true);
          if (this.pending !== pending) return;
          container.focus();
          if (this.pending !== pending) return;
          this.deliver(pending, actor, { ...identity, form: safeForm });
        } catch {
          failed();
        }
      };
      try {
        // Cancellation is scoped to this exact request. Settling or replacing
        // it aborts startup, which also removes the caller's abort listener.
        if (owner) {
          const retire = () => {
            this.settleOnce(pending, "remove", null, true, true);
          };
          owner.addEventListener("abort", retire, {
            once: true,
            signal: pending.lifetime.signal,
          });
          if (owner.aborted) return retire();
          if (this.pending !== pending) return;
        }
        const lookup = this.environment.getActor(pending.lifetime.signal);
        if (lookup && "then" in lookup) {
          lookup.then(ready, failed);
          if (this.pending === pending && !pending.actor) {
            this.armWatchdog(pending, () => {
              if (!pending.actor) {
                this.settleOnce(pending, "timeout", null, false, true);
              }
            });
          }
        } else {
          ready(lookup);
        }
      } catch {
        failed();
      }
    });
  }

  private armWatchdog(pending: PendingModal, callback: () => void): void {
    const handle = this.environment.setTimer(callback, this.watchdogDelayMs);
    if (this.pending !== pending) {
      clearDeadline(this.environment, handle);
      return;
    }
    pending.watchdog = handle;
  }

  private clearWatchdog(pending: PendingModal): void {
    const handle = pending.watchdog;
    pending.watchdog = null;
    if (handle !== null) clearDeadline(this.environment, handle);
  }

  private deliver(
    pending: PendingModal,
    actor: ModalActorLike,
    request: ModalShowRequest,
  ): void {
    const identity = { requestId: pending.requestId, epoch: pending.epoch };
    this.armWatchdog(pending, () => {
      if (this.pending !== pending) return;
      void probeModalChildAlive(
        actor,
        identity,
        this.pingTimeoutMs,
        this.environment,
        pending.lifetime.signal,
      ).then((probeResult) => {
        if (probeResult === "alive") return;
        const reason: ModalTerminalReason = probeResult === "actor-error"
          ? "actor-error"
          : probeResult === "timeout"
          ? "timeout"
          : "dead";
        this.settleOnce(pending, reason, null, true, true);
      });
    });
    if (this.pending !== pending) return;
    pending.actor = actor;
    actor.sendQuery("NRChromeModal:show", request).then(
      (response: unknown) => {
        if (!isResultEnvelope(identity, response)) {
          this.settleOnce(pending, "dead", null, true, true);
          return;
        }
        this.settleOnce(
          pending,
          response.reason,
          response.result,
          response.reason !== "submit",
          true,
        );
      },
      () => {
        this.settleOnce(pending, "actor-error", null, true, true);
      },
    );
  }

  public hide(reason: ModalTerminalReason = "hide"): void {
    const pending = this.pending;
    if (!pending) {
      this.hideOverlay();
      return;
    }
    this.settleOnce(pending, reason, null, true, true);
  }

  public setModalSize(newSize: ModalSize): void {
    this.environment.setSize({ ...this.environment.getSize(), ...newSize });
  }

  public handleBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget && this.pending !== null) {
      this.hide("backdrop");
    }
  }

  public getActiveRequestIdentity(): ModalRequestIdentity | null {
    return this.pending
      ? { requestId: this.pending.requestId, epoch: this.pending.epoch }
      : null;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    try {
      this.environment.removeKeydownListener(this.handleKeydown);
    } catch {
      // A detached window must not prevent the pending actor from retiring.
    }
    const pending = this.pending;
    if (pending) {
      this.settleOnce(pending, "remove", null, true, true);
    }
  }

  private settleOnce(
    request: PendingModal,
    reason: ModalTerminalReason,
    result: TFormResult | null,
    cancelActor: boolean,
    hideOverlay: boolean,
  ): boolean {
    if (
      request.settled ||
      this.pending !== request ||
      this.pending.requestId !== request.requestId ||
      this.pending.epoch !== request.epoch
    ) {
      return false;
    }

    request.settled = true;
    this.pending = null;
    request.lifetime.abort();
    this.clearWatchdog(request);

    if (cancelActor) {
      this.cancelActor(request, reason);
    }
    if (hideOverlay && this.epoch === request.epoch) {
      this.hideOverlay();
    }
    request.resolve(result);
    return true;
  }

  private cancelActor(
    request: PendingModal,
    reason: ModalTerminalReason,
  ): void {
    const cancel: ModalCancelRequest = {
      requestId: request.requestId,
      epoch: request.epoch,
      reason,
    };
    try {
      request.actor?.sendQuery("NRChromeModal:cancel", cancel).catch(() => {});
    } catch {
      // The actor may already be dead. Cancellation never owns another request.
    }
  }

  private hideOverlay(): void {
    const epoch = this.epoch;
    for (
      const step of [
        () => this.environment.setVisible(false),
        () => this.environment.setSize({ width: 600, height: 800 }),
        () => this.environment.focusWindow(),
        () => this.environment.notifyHidden(),
      ]
    ) {
      // A synchronous UI subscriber may already have opened another form.
      if (this.epoch !== epoch || this.pending) return;
      try {
        step();
      } catch {
        // Each effect is best-effort during teardown. Always settle the caller.
      }
    }
  }

  public static get parentElement(): HTMLElement | null {
    return this.targetParent;
  }
}
