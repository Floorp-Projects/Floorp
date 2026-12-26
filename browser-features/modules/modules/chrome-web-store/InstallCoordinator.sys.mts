/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Coordinates concurrent Chrome Web Store install work in the parent process.
 *
 * Actor instances are created per browser, but this module is shared by the
 * parent process. Keyed deduplication therefore prevents overlapping installs
 * across tabs and windows without serializing unrelated extensions.
 */
export class KeyedInstallCoordinator {
  private readonly activeOperations = new Map<string, Promise<unknown>>();

  /**
   * Run at most one operation for a key.
   *
   * A concurrent caller for the same key does not start independent work. It
   * observes the active operation through `onDuplicate`, which allows callers
   * to suppress or reshape a result that belongs to another actor. The key is
   * released when the active operation settles, so a later caller can retry.
   * Operations for other keys remain independent.
   */
  async runExclusive<T>(
    key: string,
    operation: () => Promise<T>,
    onDuplicate?: (activeOperation: Promise<T>) => Promise<T>,
  ): Promise<T> {
    const activeOperation = this.activeOperations.get(key) as
      | Promise<T>
      | undefined;
    if (activeOperation) {
      if (onDuplicate) {
        return await onDuplicate(activeOperation);
      }
      return await activeOperation;
    }

    const currentOperation = (async () => await operation())();
    this.activeOperations.set(key, currentOperation);
    try {
      return await currentOperation;
    } finally {
      if (this.activeOperations.get(key) === currentOperation) {
        this.activeOperations.delete(key);
      }
    }
  }
}

/** Shared parent-process coordinator for Chrome Web Store installs. */
export const chromeWebStoreInstallCoordinator = new KeyedInstallCoordinator();

export interface InstallTimeoutScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface InstallAttemptLifecycleOptions<TResult> {
  timeoutMs: number;
  cancelTimeoutMs: number;
  timeoutResult: TResult;
  scheduler: InstallTimeoutScheduler;
  cancel(): Promise<void> | void;
  detach(): void;
  cleanup(): Promise<void>;
}

/**
 * Owns the terminal state of one install attempt.
 *
 * The first terminal result wins. Timeout cancellation and file cleanup are
 * completed before the promise settles, while a hung cancellation is bounded
 * so per-extension coordination cannot deadlock. Cleanup is always scoped to the
 * attempt represented by this object.
 */
export class InstallAttemptLifecycle<TResult> {
  private finalized = false;
  private readonly installTimeoutHandle: unknown;
  private resolvePromise!: (result: TResult) => void;
  readonly promise: Promise<TResult>;

  constructor(
    private readonly options: InstallAttemptLifecycleOptions<TResult>,
  ) {
    this.promise = new Promise<TResult>((resolve) => {
      this.resolvePromise = resolve;
    });
    this.installTimeoutHandle = options.scheduler.setTimeout(() => {
      this.finish(options.timeoutResult, true);
    }, options.timeoutMs);
  }

  finish(result: TResult, cancelInstall: boolean): void {
    if (this.finalized) {
      return;
    }
    this.finalized = true;
    void this.finalize(result, cancelInstall);
  }

  private async finalize(
    result: TResult,
    cancelInstall: boolean,
  ): Promise<void> {
    this.clearInstallTimeout();
    if (cancelInstall) {
      await this.cancelWithTimeout();
    }

    try {
      this.options.detach();
    } catch {
      // Listener cleanup is best-effort.
    }

    try {
      await this.options.cleanup();
    } catch {
      // Temporary file cleanup is best-effort.
    }

    this.resolvePromise(result);
  }

  private clearInstallTimeout(): void {
    try {
      this.options.scheduler.clearTimeout(this.installTimeoutHandle);
    } catch {
      // Timer cleanup is best-effort.
    }
  }

  private async cancelWithTimeout(): Promise<void> {
    const cancellation = (async () => {
      try {
        await this.options.cancel();
      } catch {
        // Cancellation is best-effort because the install may already be finished.
      }
    })();

    let cancelTimeoutHandle: unknown = null;
    try {
      await Promise.race([
        cancellation,
        new Promise<void>((resolve) => {
          cancelTimeoutHandle = this.options.scheduler.setTimeout(
            () => resolve(),
            this.options.cancelTimeoutMs,
          );
        }),
      ]);
    } catch {
      // Timer failure must not prevent cleanup.
    } finally {
      if (cancelTimeoutHandle !== null) {
        try {
          this.options.scheduler.clearTimeout(cancelTimeoutHandle);
        } catch {
          // Timer cleanup is best-effort.
        }
      }
    }
  }
}
