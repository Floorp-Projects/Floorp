// SPDX-License-Identifier: MPL-2.0

import {
  ContextMenuCatalogBuilder,
  OptionalContextMenuCatalogReporter,
} from "./catalog.ts";
import {
  isContextMenuConfigEmpty,
  resolveContextMenuLevelOverride,
} from "./config.ts";
import {
  type ContextMenuConfigSnapshot,
  ContextMenuConfigStore,
} from "./config-store.ts";
import {
  ContextMenuRegistry,
  FLOORP_CONTEXT_MENU_KEY_ATTRIBUTE,
} from "./registry.ts";
import { ContextMenuTransaction } from "./transaction.ts";
import type { ContextMenuCatalogReporter } from "./types.ts";

export interface ContextMenuControllerOptions {
  window: Window;
  registry?: ContextMenuRegistry;
  configStore?: ContextMenuConfigStore;
  catalogBuilder?: ContextMenuCatalogBuilder;
  catalogReporter?: ContextMenuCatalogReporter;
  ownerId?: string;
  scheduleMicrotask?: (callback: () => void) => void;
  scheduleOpeningPass?: (callback: () => void) => void;
}

interface ElementWithPopupState extends Element {
  readonly state?: string;
}

function isPopupActive(popup: Element): boolean {
  if (!popup.isConnected) return false;
  const state = (popup as ElementWithPopupState).state;
  return state === undefined || state === "showing" || state === "open";
}

function createOwnerId(document: Document): string {
  return `context-menu-window:${Services.uuid.generateUUID().toString()}:${document.documentURI}`;
}

function hasEffectiveChanges(snapshot: ContextMenuConfigSnapshot): boolean {
  return snapshot.enabled && !isContextMenuConfigEmpty(snapshot.config);
}

const NATIVE_MUTATION_ATTRIBUTES = [
  "hidden",
  "collapsed",
  "label",
  "aria-label",
  "data-l10n-id",
  "data-lazy-l10n-id",
  "id",
  "class",
  "generateditemid",
  "ext-type",
  FLOORP_CONTEXT_MENU_KEY_ATTRIBUTE,
];

const STRUCTURAL_MUTATION_NODE_LOCAL_NAMES = new Set([
  "menu",
  "menuitem",
  "menugroup",
  "menuseparator",
]);

const MAX_MUTATION_RECONCILES_PER_OPENING = 20;

export class ContextMenuController {
  readonly #window: Window;
  readonly #document: Document;
  readonly #registry: ContextMenuRegistry;
  readonly #configStore: ContextMenuConfigStore;
  readonly #catalogBuilder: ContextMenuCatalogBuilder;
  readonly #catalogReporter: ContextMenuCatalogReporter;
  readonly #ownerId: string;
  readonly #scheduleMicrotask: (callback: () => void) => void;
  readonly #scheduleOpeningPass: (callback: () => void) => void;
  readonly #transactions = new Map<Element, ContextMenuTransaction[]>();
  readonly #mutationObservers = new Map<Element, MutationObserver>();
  readonly #generations = new WeakMap<Element, number>();
  readonly #mutationReconcileCounts = new WeakMap<Element, number>();
  readonly #completedOpeningReconciles = new WeakSet<Element>();
  #unsubscribeConfig: (() => void) | null = null;
  #attached = false;
  #destroyed = false;

  readonly #onDOMContentLoaded: EventListener = (event) => {
    if (event.target !== this.#document || this.#destroyed) return;
    this.#document.removeEventListener(
      "DOMContentLoaded",
      this.#onDOMContentLoaded,
    );
    this.seedInitialCatalog();
    this.#catalogReporter.report(
      this.#ownerId,
      this.#catalogBuilder.snapshot(),
    );
  };

  readonly #onPopupShowing: EventListener = (event) => {
    const popup = this.getEventTarget(event);
    if (!popup) return;
    if (!this.#registry.resolvePopup(popup, this.#window)) return;

    // A stale transaction must never become input to Firefox's next builder.
    this.resetPopupTree(popup);
    this.scheduleReconcile(popup, event, true);
  };

  readonly #onPopupShown: EventListener = (event) => {
    const popup = this.getEventTarget(event);
    if (!popup) return;
    if (!this.#registry.resolvePopup(popup, this.#window)) return;

    // popupshown is only a fallback for an opening pass that did not complete.
    // Once reconciliation has installed the observer, subsequent asynchronous
    // native mutations are captured without rolling back an unchanged overlay.
    if (this.#completedOpeningReconciles.has(popup)) return;
    this.scheduleReconcile(popup);
  };

  readonly #onPopupHiding: EventListener = (event) => {
    const popup = this.getEventTarget(event);
    if (!popup) return;
    this.resetPopupTree(popup);

    if (event.type === "popuphiding") {
      // Gecko can cancel popuphiding for non-native popups. Native handlers
      // still receive the original DOM because rollback happens in capture;
      // restore the overlay after dispatch when the close was cancelled.
      this.#scheduleMicrotask(() => {
        if (
          !this.#destroyed && event.defaultPrevented && isPopupActive(popup)
        ) {
          this.scheduleReconcile(popup);
        }
      });
    }
  };

  constructor(options: ContextMenuControllerOptions) {
    this.#window = options.window;
    this.#document = options.window.document;
    this.#registry = options.registry ?? new ContextMenuRegistry();
    this.#configStore = options.configStore ?? new ContextMenuConfigStore();
    this.#catalogBuilder = options.catalogBuilder ??
      new ContextMenuCatalogBuilder(this.#registry);
    this.#catalogReporter = options.catalogReporter ??
      new OptionalContextMenuCatalogReporter();
    this.#ownerId = options.ownerId ?? createOwnerId(this.#document);
    // `queueMicrotask` is a WebIDL Window method in Gecko. Storing the bare
    // function and later invoking it through this private field would bind the
    // controller as its receiver and throw before reconciliation can run.
    this.#scheduleMicrotask = options.scheduleMicrotask ??
      ((callback) => this.#window.queueMicrotask(callback));
    this.#scheduleOpeningPass = options.scheduleOpeningPass ??
      ((callback) => {
        this.#window.requestAnimationFrame(() => callback());
      });
  }

  attach(): void {
    if (this.#attached || this.#destroyed) return;
    this.#attached = true;
    this.#document.addEventListener(
      "popupshowing",
      this.#onPopupShowing,
      true,
    );
    this.#document.addEventListener(
      "popuphiding",
      this.#onPopupHiding,
      true,
    );
    this.#document.addEventListener(
      "popupshown",
      this.#onPopupShown,
      true,
    );
    this.#document.addEventListener(
      "popuphidden",
      this.#onPopupHiding,
      true,
    );
    this.#unsubscribeConfig = this.#configStore.subscribe(() => {
      // Never keep an overlay based on a stale preference snapshot.
      const openPopups = new Set([
        ...this.#mutationObservers.keys(),
        ...this.#transactions.keys(),
      ]);
      this.stopObservingAllPopups();
      this.rollbackAll();
      for (const popup of openPopups) {
        if (isPopupActive(popup)) this.scheduleReconcile(popup);
      }
    });
    this.#configStore.start();
    // Secondary-document Window Actors can attach at DOMDocElementInserted,
    // before the parser has created any menus. Capture their static rows once
    // parsing finishes so they are available without opening every popup first.
    if (this.#document.readyState === "loading") {
      this.#document.addEventListener(
        "DOMContentLoaded",
        this.#onDOMContentLoaded,
      );
    }
    this.seedInitialCatalog();
    this.#catalogReporter.report(
      this.#ownerId,
      this.#catalogBuilder.snapshot(),
    );
    this.#catalogReporter.registerRefresh?.(
      this.#ownerId,
      () => this.refreshCatalog(),
    );
  }

  /**
   * Most browser chrome menus already exist in the document before their first
   * popupshowing event. Publish those static rows so the Hub is useful on a
   * cold start. They intentionally remain incomplete until Firefox builds the
   * menu for a real click context.
   */
  private seedInitialCatalog(): void {
    for (const popup of this.#document.querySelectorAll("menupopup")) {
      try {
        const surface = this.#registry.resolvePopup(popup, this.#window);
        if (
          !surface || this.#mutationObservers.has(surface.rootPopup) ||
          this.#mutationObservers.has(popup) ||
          this.#transactions.has(surface.rootPopup) ||
          this.#transactions.has(popup)
        ) {
          continue;
        }
        // Static rows are shared by every declared click profile. Seed child
        // popups too, so editing a link/image or submenu needs no prior click.
        // These captures never claim context-specific native visibility.
        for (const profile of surface.adapter.profiles) {
          this.#catalogBuilder.seed({ ...surface, profileKey: profile.key });
        }
      } catch (error) {
        // One Firefox-owned menu changing shape must not prevent the remaining
        // adapters, config observation, or popup event handlers from starting.
        console.error(
          "[ContextMenuCustomizer] Initial catalog capture failed",
          error,
        );
      }
    }
  }

  private refreshCatalog(): void {
    if (this.#destroyed) return;
    const previous = this.#catalogBuilder.snapshot();
    this.seedInitialCatalog();
    const next = this.#catalogBuilder.snapshot();
    // Unchanged reads must not advance the service revision and trigger the
    // settings page's revision poll to request another refresh indefinitely.
    if (JSON.stringify(previous.surfaces) !== JSON.stringify(next.surfaces)) {
      this.#catalogReporter.report(this.#ownerId, next);
    }
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#document.removeEventListener(
      "DOMContentLoaded",
      this.#onDOMContentLoaded,
    );
    if (this.#attached) {
      this.#document.removeEventListener(
        "popupshowing",
        this.#onPopupShowing,
        true,
      );
      this.#document.removeEventListener(
        "popuphiding",
        this.#onPopupHiding,
        true,
      );
      this.#document.removeEventListener(
        "popupshown",
        this.#onPopupShown,
        true,
      );
      this.#document.removeEventListener(
        "popuphidden",
        this.#onPopupHiding,
        true,
      );
    }
    this.#attached = false;
    this.#unsubscribeConfig?.();
    this.#unsubscribeConfig = null;
    this.stopObservingAllPopups();
    this.rollbackAll();
    this.#configStore.destroy();
    this.#catalogReporter.removeOwner(this.#ownerId);
  }

  private getEventTarget(event: Event): Element | null {
    const target = event.target;
    if (!(target instanceof this.#window.Element)) return null;
    return target as Element;
  }

  private scheduleReconcile(
    popup: Element,
    openingEvent?: Event,
    afterCurrentMicrotasks = false,
  ): void {
    const generation = (this.#generations.get(popup) ?? 0) + 1;
    this.#generations.set(popup, generation);

    const reconcile = () => {
      if (this.#destroyed) return;
      this.pruneDisconnectedPopups();
      if (openingEvent?.defaultPrevented) return;
      if (this.#generations.get(popup) !== generation) return;
      if (!isPopupActive(popup)) return;

      // Always return to native DOM before observing or reapplying so every
      // reconciliation starts from the current native builder output.
      this.stopObservingPopup(popup);
      let shouldObserve = false;
      let completed = false;
      try {
        this.rollbackPopup(popup);
        const surface = this.#registry.resolvePopup(popup, this.#window);
        if (!surface) return;
        shouldObserve = true;

        if (this.#catalogBuilder.capture(surface)) {
          this.#catalogReporter.report(
            this.#ownerId,
            this.#catalogBuilder.snapshot(),
          );
        }

        const snapshot = this.#configStore.getSnapshot();
        if (!hasEffectiveChanges(snapshot)) {
          completed = true;
          return;
        }

        const applied: ContextMenuTransaction[] = [];
        for (
          const container of [
            surface,
            ...this.#registry.resolveVirtualContainers(surface),
          ]
        ) {
          const containerLevel = resolveContextMenuLevelOverride(
            snapshot.config,
            container.adapter.key,
            container.profileKey,
            container.containerKey,
          );
          if (
            !containerLevel ||
            (containerLevel.hidden.length === 0 &&
              containerLevel.order.length === 0)
          ) {
            continue;
          }
          const transaction = new ContextMenuTransaction(
            container,
            this.#registry,
            containerLevel,
          );
          if (transaction.apply()) applied.push(transaction);
          else transaction.rollback();
        }
        if (applied.length > 0) this.#transactions.set(popup, applied);
        completed = true;
      } finally {
        if (shouldObserve && !this.#destroyed && isPopupActive(popup)) {
          this.observePopup(popup);
          if (completed) this.#completedOpeningReconciles.add(popup);
        }
      }
    };

    if (!afterCurrentMicrotasks) {
      this.#scheduleMicrotask(reconcile);
      return;
    }

    // popupshowing is observed in capture so rollback precedes Firefox's
    // builder. The animation-frame boundary runs after the dispatch task and
    // its complete microtask checkpoint, while still applying before the next
    // paint. This keeps arbitrarily nested native builder microtasks on the
    // unmodified DOM. popupshown may reconcile sooner and invalidate this pass.
    this.#scheduleOpeningPass(reconcile);
  }

  private observePopup(popup: Element): void {
    this.stopObservingPopup(popup);
    const observer = new this.#window.MutationObserver(
      (records: MutationRecord[]) => {
        if (!this.hasEffectiveMutation(popup, records)) {
          return;
        }
        if (this.#destroyed || !isPopupActive(popup)) {
          this.stopObservingPopup(popup);
          this.rollbackPopup(popup);
          return;
        }
        const reconcileCount = (this.#mutationReconcileCounts.get(popup) ?? 0) +
          1;
        this.#mutationReconcileCounts.set(popup, reconcileCount);
        this.stopObservingPopup(popup);
        this.rollbackPopup(popup);
        if (reconcileCount >= MAX_MUTATION_RECONCILES_PER_OPENING) {
          console.error(
            "[ContextMenuCustomizer] Mutation reconciliation circuit breaker tripped; keeping the native menu for this popup opening",
          );
          return;
        }
        this.scheduleReconcile(popup);
      },
    );
    observer.observe(popup, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: NATIVE_MUTATION_ATTRIBUTES,
    });
    this.#mutationObservers.set(popup, observer);
  }

  private hasEffectiveMutation(
    popup: Element,
    records: readonly MutationRecord[],
  ): boolean {
    const seenAttributes = new Map<Element, Set<string>>();
    for (const record of records) {
      if (!this.isMutationInPopupLevel(popup, record)) continue;
      if (
        record.type === "childList" &&
        !this.isStructuralMenuMutation(popup, record)
      ) {
        continue;
      }
      if (record.type !== "attributes") return true;
      const name = record.attributeName;
      if (!name) continue;
      const element = record.target as Element;
      const names = seenAttributes.get(element) ?? new Set<string>();
      if (names.has(name)) continue;
      names.add(name);
      seenAttributes.set(element, names);
      // Reordering can wake other menu observers, such as Workspaces, which
      // rewrite the existing label. Reacting to that write would reorder again
      // and starve the browser in a MutationObserver loop. Compare the first
      // old value in the batch with the final value, including change/revert
      // sequences, while still reconciling actual native attribute changes.
      if (record.oldValue !== element.getAttribute(name)) return true;
    }
    return false;
  }

  private isStructuralMenuMutation(
    popup: Element,
    record: MutationRecord,
  ): boolean {
    const target = record.target;
    if (target.nodeType !== 1) return false;
    const targetElement = target as Element;
    if (targetElement !== popup && targetElement.localName !== "menugroup") {
      return false;
    }
    return [
      ...Array.from(record.addedNodes),
      ...Array.from(record.removedNodes),
    ].some((node) =>
      node !== null &&
      node.nodeType === 1 &&
      STRUCTURAL_MUTATION_NODE_LOCAL_NAMES.has((node as Element).localName)
    );
  }

  private isMutationInPopupLevel(
    popup: Element,
    record: MutationRecord,
  ): boolean {
    if (record.target.nodeType !== 1) return false;
    let current: Element | null = record.target as Element;
    while (current && current !== popup) {
      // A child menupopup has its own popup lifecycle and observer. The parent
      // still observes menugroup descendants, which are virtual containers.
      if (current.localName === "menupopup") return false;
      current = current.parentElement;
    }
    return current === popup;
  }

  private stopObservingPopup(popup: Element): void {
    this.#mutationObservers.get(popup)?.disconnect();
    this.#mutationObservers.delete(popup);
  }

  private stopObservingAllPopups(): void {
    for (const observer of this.#mutationObservers.values()) {
      observer.disconnect();
    }
    this.#mutationObservers.clear();
  }

  private resetPopupTree(rootPopup: Element): void {
    this.pruneDisconnectedPopups();
    const popups = new Set([
      rootPopup,
      ...this.#mutationObservers.keys(),
      ...this.#transactions.keys(),
    ]);
    for (const popup of popups) {
      if (popup !== rootPopup && !rootPopup.contains(popup)) continue;
      this.#generations.set(popup, (this.#generations.get(popup) ?? 0) + 1);
      this.#mutationReconcileCounts.delete(popup);
      this.#completedOpeningReconciles.delete(popup);
      this.stopObservingPopup(popup);
      this.rollbackPopup(popup);
    }
  }

  private pruneDisconnectedPopups(): void {
    const popups = new Set([
      ...this.#mutationObservers.keys(),
      ...this.#transactions.keys(),
    ]);
    for (const popup of popups) {
      if (popup.isConnected) continue;
      this.#generations.set(popup, (this.#generations.get(popup) ?? 0) + 1);
      this.#mutationReconcileCounts.delete(popup);
      this.#completedOpeningReconciles.delete(popup);
      this.stopObservingPopup(popup);
      this.rollbackPopup(popup);
    }
  }

  private rollbackPopup(popup: Element): void {
    const transactions = this.#transactions.get(popup);
    if (!transactions) return;
    for (let index = transactions.length - 1; index >= 0; index--) {
      transactions[index].rollback();
    }
    this.#transactions.delete(popup);
  }

  private rollbackAll(): void {
    for (const transactions of this.#transactions.values()) {
      for (let index = transactions.length - 1; index >= 0; index--) {
        transactions[index].rollback();
      }
    }
    this.#transactions.clear();
  }
}
