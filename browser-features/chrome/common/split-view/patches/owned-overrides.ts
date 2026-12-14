// SPDX-License-Identifier: MPL-2.0

// Stacking our own patches can restore a retired callback on teardown.
// Different browser windows and independent keys have separate owners.
const owned = new WeakMap<object, Set<string>>();

// Native methods can be inherited or can already be instance overrides.
// Keep the complete descriptors so teardown cannot turn an inherited method
// into a bound copy or clobber a later owner on the same window.
export class SplitViewOverrides {
  #live = true;
  readonly #undo: Array<() => boolean> = [];

  get live(): boolean {
    return this.#live;
  }

  define<T extends object>(
    target: T,
    key: string,
    descriptor: PropertyDescriptor & ThisType<T>,
  ): void {
    if (!this.#live) throw new Error("Split View overrides already released");
    const slots = owned.get(target) ?? new Set<string>();
    if (slots.has(key)) throw new Error("Split View override already owned");
    const original = Object.getOwnPropertyDescriptor(target, key);
    const next = {
      configurable: true,
      enumerable: original?.enumerable ?? false,
      ...descriptor,
    };
    slots.add(key);
    owned.set(target, slots);
    try {
      Object.defineProperty(target, key, next);
    } catch (error) {
      slots.delete(key);
      throw error;
    }
    this.#undo.push(() => {
      try {
        const current = Object.getOwnPropertyDescriptor(target, key);
        if (
          !current || current.value !== next.value ||
          current.set !== next.set ||
          current.get !== next.get || current.writable !== next.writable ||
          current.configurable !== next.configurable ||
          current.enumerable !== next.enumerable
        ) return false;
        if (!original) return Reflect.deleteProperty(target, key);
        Object.defineProperty(target, key, original);
        return true;
      } finally {
        slots.delete(key);
      }
    });
  }

  method(target: object, key: string, value: (...args: never[]) => void): void {
    this.define(target, key, { value, writable: true });
  }

  // A false result means at least one slot was not ours to restore. In
  // that case shared visual state may already belong to a replacement.
  release(): boolean {
    if (!this.#live) return false;
    this.#live = false;
    let all = true;
    for (const undo of this.#undo.splice(0).reverse()) {
      try {
        if (!undo()) all = false;
      } catch {
        all = false;
      }
    }
    return all;
  }
}
