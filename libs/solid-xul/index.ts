// SPDX-License-Identifier: MPL-2.0

import { createRoot, type JSX, onCleanup } from "solid-js";
import type { RootFunction } from "solid-js/types/reactive/signal.js";
import { createRenderer } from "solid-js/universal";
import type { ViteHotContext } from "vite/types/hot.js";
import * as t from "io-ts";

const isEventListener = (value: unknown) => {
  return (
    typeof value === "function" ||
    (typeof value === "object" && Object.hasOwn(value!, "handleEvent"))
  );
};

const CStyleObject = t.record(t.string, t.string);

const hotCtxMap = new Map<ViteHotContext, Array<() => void>>();
const unloadDisposalCounts = new WeakMap<EventTarget, number>();

/** True while a root is being disposed because its lifecycle target is unloading. */
export function isUnloadDisposalInProgress(target: EventTarget): boolean {
  return (unloadDisposalCounts.get(target) ?? 0) > 0;
}

/** Marks an unload-caused disposal as active, preserving the state through nested disposals. */
function beginUnloadDisposal(target: EventTarget): void {
  unloadDisposalCounts.set(target, (unloadDisposalCounts.get(target) ?? 0) + 1);
}

/** Ends one unload-caused disposal, clearing the state only after the outermost disposal finishes. */
function endUnloadDisposal(target: EventTarget): void {
  const remaining = (unloadDisposalCounts.get(target) ?? 0) - 1;
  if (remaining > 0) unloadDisposalCounts.set(target, remaining);
  else unloadDisposalCounts.delete(target);
}

const {
  render: _render_unused,
  effect,
  memo,
  createComponent,
  createElement,
  createTextNode,
  insertNode,
  /**
   * insertBefore
   */
  insert,
  spread,
  setProp,
  mergeProps,
} = createRenderer<JSX.Element>({
  createElement: (tag: string): Element => {
    if (tag.startsWith("xul:")) {
      // deno-lint-ignore no-explicit-any
      return (document as any).createXULElement(tag.replace("xul:", ""));
    }
    return document!.createElement(tag);
  },
  createTextNode: (value: string): Text => {
    return document!.createTextNode(value);
  },
  replaceText: (textNode: Text, value: string): void => {
    textNode.data = value;
  },
  isTextNode: (node: Node): boolean => {
    return node.nodeType === 3;
  },
  setProperty: <T>(
    node: JSX.Element,
    name: string,
    value: T,
    _prev?: T,
  ): void => {
    if (node instanceof Element) {
      if (value === null || value === undefined) {
        node.removeAttribute(name);
        return;
      }

      const resultStyleObject = CStyleObject.decode(value);
      if (isEventListener(value)) {
        //? the eventListener name is on~~~
        //? so have to remove the `on`
        const evName = name.slice(2).toLowerCase();
        node.addEventListener(evName, value as EventListener);
      } else if (resultStyleObject._tag === "Right") {
        let tmp = "";
        for (const [idx, v] of Object.entries(resultStyleObject.right)) {
          tmp += `${idx}:${v};`;
        }
        node.setAttribute(name, tmp);
      } else if (typeof value === "string") {
        node.setAttribute(name, value);
      } else if (typeof value === "number" || typeof value === "boolean") {
        node.setAttribute(name, value.toString());
      } else {
        throw Error(
          `unreachable! @nora/solid-xul:setProperty the value is not EventListener, style object, string, number, nor boolean | is ${value}`,
        );
      }
    } else {
      throw Error(
        `unreachable! @nora/solid-xul:setProperty the node is not Element | is ${node}`,
      );
    }
  },
  insertNode: (parent: Node, node: JSX.Element, anchor?: Node): void => {
    //console.log(node);
    if (node instanceof Node) {
      parent.insertBefore(node, anchor ?? null);
    } else {
      throw Error(
        "unreachable! @nora/solid-xul:setProperty insertNode `node` is not Node",
      );
    }
  },
  removeNode: (parent: Node, node: JSX.Element): void => {
    if (node instanceof Node) {
      parent.removeChild(node);
    } else {
      throw Error(
        "unreachable! @nora/solid-xul:setProperty insertNode `node` is not Element nor XULElement",
      );
    }
  },
  getParentNode: (node: Node): JSX.Element => {
    return node.parentNode;
  },
  getFirstChild: (node: Node): JSX.Element => {
    return node.firstChild;
  },
  getNextSibling: (node: Node): JSX.Element => {
    return node.nextSibling;
  },
});

/**
 * @description This render must be called inside of NoraComponentBase or createRootHMR
 * @param code
 * @param node
 * @param options
 * @returns
 */

const removeRenderedValue = (value: unknown): void => {
  let current = value;
  while (typeof current === "function") {
    current = current();
  }
  if (current instanceof Node) {
    current.parentNode?.removeChild(current);
  } else if (Array.isArray(current)) {
    current.forEach(removeRenderedValue);
  }
};

const _render = (
  code: () => JSX.Element,
  node: JSX.Element,
  options?: { marker?: Element; hotCtx?: ViteHotContext },
) => {
  let startMarker: Comment | undefined;
  let endMarker: Comment | undefined;
  let insertionMarker: Node | undefined = options?.marker;
  if (
    options?.marker &&
    node instanceof Node &&
    options.marker.parentNode === node
  ) {
    startMarker = document.createComment("nora-render-start");
    endMarker = document.createComment("nora-render-end");
    node.insertBefore(startMarker, options.marker);
    node.insertBefore(endMarker, options.marker);
    insertionMarker = endMarker;
  }
  let elem: unknown;
  try {
    elem = insert(
      node,
      code(),
      insertionMarker,
    );
  } catch (error) {
    startMarker?.parentNode?.removeChild(startMarker);
    endMarker?.parentNode?.removeChild(endMarker);
    throw error;
  }
  const disposer = onCleanup(() => {
    console.log("[nora@solid-xul] cleanup");
    if (startMarker && endMarker) {
      let current = endMarker.previousSibling;
      while (current && current !== startMarker) {
        const previous = current.previousSibling;
        current.parentNode?.removeChild(current);
        current = previous;
      }
      startMarker.parentNode?.removeChild(startMarker);
      endMarker.parentNode?.removeChild(endMarker);
    } else {
      removeRenderedValue(elem);
    }
  });
  return disposer;
};

function isClosedWindow(target: EventTarget | null): boolean {
  return target !== null && "closed" in target && target.closed === true;
}

export function createRootHMR<T>(
  fn: RootFunction<T>,
  hotCtx?: ViteHotContext,
  lifecycleTarget: EventTarget | null = typeof window === "undefined"
    ? null
    : window,
) {
  if (isClosedWindow(lifecycleTarget)) {
    throw new Error("Cannot initialize a Solid root for a closed window");
  }
  return createRoot((disposeSolidRoot) => {
    let disposed = false;
    const dispose = (event?: Event) => {
      if (disposed) return;
      disposed = true;
      const target = lifecycleTarget;
      const unloadDisposal = event?.type === "unload" && target !== null;
      if (unloadDisposal && target) beginUnloadDisposal(target);
      target?.removeEventListener("unload", dispose);
      lifecycleTarget = null;
      if (hotCtx) {
        const remaining = hotCtxMap.get(hotCtx)?.filter((root) =>
          root !== dispose
        );
        if (remaining?.length) hotCtxMap.set(hotCtx, remaining);
        else hotCtxMap.delete(hotCtx);
      }
      try {
        disposeSolidRoot();
      } finally {
        if (unloadDisposal && target) endUnloadDisposal(target);
      }
    };
    lifecycleTarget?.addEventListener("unload", dispose, { once: true });

    try {
      const ret = fn(dispose);
      if (isClosedWindow(lifecycleTarget)) dispose();
      if (hotCtx && !disposed) {
        hotCtxMap.set(hotCtx, [...(hotCtxMap.get(hotCtx) ?? []), dispose]);
        console.debug("register disposer to hotCtx in createRoot");
        if (
          !hotCtx.data.__solidXulExternalDisposeOwner &&
          !hotCtx.data.__solidXulDisposeRegistered
        ) {
          hotCtx.data.__solidXulDisposeRegistered = true;
          hotCtx.dispose(() => {
            try {
              disposeRoot(hotCtx);
            } finally {
              hotCtx.data.__solidXulDisposeRegistered = false;
            }
          });
        }
      }
      return ret;
    } catch (error) {
      try {
        dispose();
      } catch (cleanupError) {
        console.error("[nora@solid-xul] failed root cleanup:", cleanupError);
      }
      throw error;
    }
  });
}

/**
 * Manually dispose all Solid roots registered for the given hot context.
 *
 * Vite's `import.meta.hot.dispose` only retains the **last** registered
 * callback (see https://github.com/vitejs/vite/issues/16283), so when a module
 * creates multiple reactive roots under the same `hotCtx`, earlier dispose
 * registrations get overwritten and their cleanups never run.
 *
 * This function provides an explicit escape hatch: callers can drain all
 * disposers for a hot context on demand — independent of Vite's internal
 * dispose scheduling.
 */
export function disposeRoot(hotCtx: ViteHotContext): void {
  const disposers = hotCtxMap.get(hotCtx);
  if (disposers) {
    hotCtxMap.delete(hotCtx);
    for (const dispose of disposers) {
      try {
        dispose();
      } catch (e) {
        console.error("[nora@solid-xul] disposeRoot error:", e);
      }
    }
  }
}

export {
  _render as render,
  createComponent,
  createElement,
  createTextNode,
  effect,
  /**
   * insertBefore
   * @deprecated please use render with marker
   */
  insert,
  insertNode,
  memo,
  mergeProps,
  setProp,
  spread,
};

export { onCleanup } from "solid-js";
