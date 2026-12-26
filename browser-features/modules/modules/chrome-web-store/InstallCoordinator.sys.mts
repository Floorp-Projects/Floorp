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
  cleanupTimeoutMs: number;
  timeoutResult: TResult;
  scheduler: InstallTimeoutScheduler;
  cancel(): Promise<void> | void;
  detach(): void;
  cleanup(): Promise<void>;
}

export interface InstallPreparationOptions {
  timeoutMs: number;
  scheduler: InstallTimeoutScheduler;
}

/**
 * Run cleanup while respecting a short upper bound.
 *
 * Cleanup normally completes before the caller continues, but a removal that
 * never settles must not hold the keyed install operation forever. The cleanup
 * promise is catch-wrapped before the race so a late rejection cannot become
 * unhandled or replace the result owned by the caller.
 */
export async function runBestEffortCleanupWithTimeout(
  cleanup: () => Promise<void>,
  timeoutMs: number,
  scheduler: InstallTimeoutScheduler,
): Promise<void> {
  const cleanupPromise = (async () => {
    try {
      await cleanup();
    } catch {
      // Cleanup is best-effort.
    }
  })();

  let resolveTimeout!: () => void;
  const timeout = new Promise<void>((resolve) => {
    resolveTimeout = resolve;
  });

  let timeoutHandle: unknown;
  try {
    timeoutHandle = scheduler.setTimeout(() => {
      resolveTimeout();
    }, timeoutMs);
  } catch {
    // If no deadline can be scheduled, do not risk waiting forever.
    return;
  }
  if (timeoutHandle == null) {
    return;
  }

  try {
    await Promise.race([cleanupPromise, timeout]);
  } finally {
    try {
      scheduler.clearTimeout(timeoutHandle);
    } catch {
      // Timer cleanup is best-effort.
    }
  }
}

/**
 * Bounds one extension-install preparation phase.
 *
 * Each step is started through `run`, so an expired preparation cannot start
 * further work. Expiration aborts `signal` for cancellable operations such as
 * fetch and rejects the current step boundary. If an uncancellable operation
 * settles later, its value is discarded with the already-rejected boundary;
 * downstream preparation or installation work is never resumed.
 */
export class BoundedInstallPreparation {
  private readonly abortController = new AbortController();
  private readonly expirationListeners = new Set<() => void>();
  private readonly timeoutHandle: unknown;
  private expired = false;
  private completed = false;

  constructor(private readonly options: InstallPreparationOptions) {
    this.timeoutHandle = options.scheduler.setTimeout(() => {
      this.expire();
    }, options.timeoutMs);
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isExpired(): boolean {
    return this.expired;
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.throwIfExpired();

    return await new Promise<T>((resolve, reject) => {
      const onExpire = () => {
        reject(this.createTimeoutError());
      };
      this.expirationListeners.add(onExpire);

      let operationPromise: Promise<T>;
      try {
        operationPromise = operation();
      } catch (error) {
        this.expirationListeners.delete(onExpire);
        reject(error);
        return;
      }

      operationPromise.then(
        (value) => {
          this.expirationListeners.delete(onExpire);
          resolve(value);
        },
        (error) => {
          this.expirationListeners.delete(onExpire);
          reject(error);
        },
      );
    });
  }

  complete(): void {
    if (this.completed) {
      return;
    }
    this.completed = true;
    this.clearDeadline();
  }

  private expire(): void {
    if (this.expired || this.completed) {
      return;
    }
    this.expired = true;
    this.clearDeadline();
    this.abortController.abort();

    const listeners = [...this.expirationListeners];
    this.expirationListeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }

  private throwIfExpired(): void {
    if (this.expired) {
      throw this.createTimeoutError();
    }
  }

  private createTimeoutError(): Error {
    return new Error("Chrome Web Store install preparation timed out");
  }

  private clearDeadline(): void {
    try {
      this.options.scheduler.clearTimeout(this.timeoutHandle);
    } catch {
      // Timer cleanup is best-effort.
    }
  }
}

/**
 * Owns the terminal state of one install attempt.
 *
 * The first terminal result wins. Timeout cancellation and file cleanup are
 * normally completed before the promise settles, while hung cancellation or
 * cleanup is bounded so per-extension coordination cannot deadlock. Cleanup is
 * always scoped to the attempt represented by this object.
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

    await runBestEffortCleanupWithTimeout(
      this.options.cleanup,
      this.options.cleanupTimeoutMs,
      this.options.scheduler,
    );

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
