// SPDX-License-Identifier: MPL-2.0

import type {
  M3cPreparation,
  M3cPreparedOperation,
  M3cQueueKind,
} from "./M3cSerialQueue.types.ts";

export class M3cSerialQueue {
  readonly #capacity: number;
  #accepting = true;
  #operationCount = 0;
  readonly #waiting: { packageOnly: boolean; run(): Promise<void> }[] = [];
  #queue: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | null = null;

  constructor(capacity = 16) {
    this.#capacity = capacity;
  }

  get pendingCount(): number {
    return this.#operationCount;
  }

  schedule<T>(
    prepare: () => M3cPreparedOperation<T>,
    kind: M3cQueueKind = "transaction",
  ): Promise<T> {
    if (!this.#accepting) return Promise.reject(new Error("facade-closed"));
    const reserved = kind === "disable" &&
      this.#operationCount === this.#capacity;
    if (!reserved && this.#operationCount >= this.#capacity) {
      return Promise.reject(new Error("busy"));
    }
    this.#operationCount += 1;

    let resolvePreparation!: (preparation: M3cPreparation<T>) => void;
    const preparation = new Promise<M3cPreparation<T>>((resolve) => {
      resolvePreparation = resolve;
    });
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const entry = {
      packageOnly: false,
      run: async () => {
        try {
          const prepared = await preparation;
          if ("error" in prepared) throw prepared.error;
          resolve(await prepared.operation());
        } catch (error) {
          reject(error);
        } finally {
          this.#operationCount--;
        }
      },
    };
    // A stop may always pass queued package work, even below capacity. No transaction,
    // fault hook or reentrant preparation can lose its reserved position.
    let position = this.#waiting.length;
    if (kind === "disable") {
      while (position && this.#waiting[position - 1].packageOnly) position--;
    }
    this.#waiting.splice(position, 0, entry);
    this.#queue = this.#queue.then(() => this.#waiting.shift()!.run());

    try {
      resolvePreparation({ operation: prepare() });
      entry.packageOnly = kind === "package";
    } catch (error) {
      resolvePreparation({ error });
    }
    return promise;
  }

  close(close: () => Promise<void>): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#accepting = false;
    this.#closePromise = this.#queue.then(close);
    return this.#closePromise;
  }
}
