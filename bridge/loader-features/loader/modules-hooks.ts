// SPDX-License-Identifier: MPL-2.0

// The loader module is scoped to one chrome window. Keep completed outcomes
// for late subscribers, but only unfinished modules need a resolver.
const outcomes = new Map<string, Promise<void>>();
const pending = new Map<string, PromiseWithResolvers<void>>();
let closed = false;

export function onModuleLoaded(module: string): Promise<void> {
  const outcome = outcomes.get(module);
  if (outcome) return outcome;
  if (closed) return Promise.reject(new Error("Module Not Found"));

  const state = Promise.withResolvers<void>();
  // A load can fail before anyone subscribes. Observe the rejection here
  // while returning the original rejected promise to every subscriber.
  void state.promise.catch(() => {});
  outcomes.set(module, state.promise);
  pending.set(module, state);
  return state.promise;
}

// Only index.ts completes individual modules and closes the initial batch.
export function _registerModuleLoadState(module: string, isLoaded: boolean) {
  if (closed) return;
  if (!outcomes.has(module)) onModuleLoaded(module);
  const state = pending.get(module);
  if (!state) return;
  pending.delete(module);
  if (isLoaded) state.resolve();
  else state.reject(new Error(`Failed to load module : ${module}`));
}

export function _rejectOtherLoadStates(): Promise<void> {
  // Seal before any promise reactions can publish a late result. A failure
  // already delivered to its subscribers must not interrupt this pass.
  closed = true;
  for (const state of pending.values()) {
    state.reject(new Error("Module Not Found"));
  }
  pending.clear();
  return Promise.resolve();
}
