// SPDX-License-Identifier: MPL-2.0

import {
  noraComponent,
  NoraComponentBase,
} from "#features-chrome/utils/base.ts";
import { getOwner, onCleanup, runWithOwner } from "solid-js";
import { classifyWheelEvent, emptyWheelGuardState } from "./classifier.ts";
import {
  type InstalledWheelGuard,
  TAB_STRIP_WHEEL_GUARD_PREF,
  WHEEL_GUARD_AXIS_QUARANTINE,
  WHEEL_GUARD_SUPPORTED_MASK,
  type WheelGuardEnvironment,
  type WheelGuardGlobalObject,
  type WheelGuardReadout,
} from "./types.ts";

interface NativeArrowScrollbox extends Element {
  readonly overflowing?: boolean;
  readonly isRTLScrollbox?: boolean;
}

interface NativeTabContainer extends EventTarget {
  readonly verticalMode?: boolean;
  readonly arrowScrollbox?: NativeArrowScrollbox;
}

const WHEEL_LISTENER_OPTIONS: AddEventListenerOptions = {
  capture: true,
  passive: false,
};

export function installWheelGuard(
  prefValue: number,
  environment: WheelGuardEnvironment,
  current: () => boolean = () => true,
): InstalledWheelGuard | null {
  const mode = prefValue & WHEEL_GUARD_SUPPORTED_MASK;
  if (mode === 0) {
    return null;
  }

  let state = emptyWheelGuardState();
  let destroyed = false;
  let attached = false;
  const { target, globalObject } = environment;
  const readout: WheelGuardReadout = {
    mode,
    unsupportedBits: prefValue & ~WHEEL_GUARD_SUPPORTED_MASK,
    axisDropped: 0,
    reversalDropped: 0,
    passed: 0,
    ignored: 0,
    lastDecision: null,
    reset: () => {
      state = emptyWheelGuardState();
      readout.axisDropped = 0;
      readout.reversalDropped = 0;
      readout.passed = 0;
      readout.ignored = 0;
      readout.lastDecision = null;
    },
  };

  const onWheel = (event: Event): void => {
    if (
      !attached || destroyed || !current() || !(event instanceof WheelEvent)
    ) {
      return;
    }
    const classification = classifyWheelEvent(
      {
        mode,
        deltaMode: event.deltaMode,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        timestamp: environment.timestampFor(event),
        overflowing: environment.isOverflowing(),
        verticalTabStrip: environment.isVerticalTabStrip(),
        rtl: environment.isRtl(),
      },
      state,
    );
    // A native read can retire the window during the current event.
    if (destroyed || !current()) return;
    state = classification.state;
    readout.lastDecision = classification.decision;

    if (classification.outcome === "ignore") {
      readout.ignored += 1;
      return;
    }
    if (classification.outcome === "pass") {
      readout.passed += 1;
      return;
    }

    if (classification.decision === "dropped-axis") {
      readout.axisDropped += 1;
    } else {
      readout.reversalDropped += 1;
    }
    event.stopPropagation();
    event.preventDefault();
  };

  function destroy() {
    if (destroyed) return;
    // Revoke first. A failed native removal must still be reported to
    // the owner, but a retained listener can no longer consume input.
    destroyed = true;
    state = emptyWheelGuardState();
    try {
      target.removeEventListener("wheel", onWheel, WHEEL_LISTENER_OPTIONS);
    } finally {
      if (globalObject.__floorpWheelGuard === readout) {
        delete globalObject.__floorpWheelGuard;
      }
    }
  }

  try {
    target.addEventListener("wheel", onWheel, WHEEL_LISTENER_OPTIONS);
    // A nested replacement must keep its own readout. Input is allowed
    // only after this registration has finished and is still current.
    if (current()) globalObject.__floorpWheelGuard = readout;
    if (!current()) {
      destroy();
      return null;
    }
    attached = true;
    return { readout, destroy };
  } catch (error) {
    destroy();
    throw error;
  }
}

@noraComponent(import.meta.hot)
export default class TabStripWheelGuard extends NoraComponentBase {
  init(): void {
    let prefValue = 0;
    try {
      prefValue = Services.prefs.getIntPref(TAB_STRIP_WHEEL_GUARD_PREF, 0);
    } catch {
      return;
    }
    if ((prefValue & WHEEL_GUARD_SUPPORTED_MASK) === 0) {
      return;
    }

    whenTabStripReady(
      document,
      () => globalThis.gBrowser?.tabContainer as NativeTabContainer | undefined,
      (tabContainer) => this.attach(prefValue, tabContainer),
    );
  }

  private attach(prefValue: number, tabContainer: NativeTabContainer) {
    const globalObject = globalThis as unknown as WheelGuardGlobalObject;
    const environment: WheelGuardEnvironment = {
      target: tabContainer,
      globalObject,
      isOverflowing: () => Boolean(tabContainer.arrowScrollbox?.overflowing),
      isVerticalTabStrip: () => Boolean(tabContainer.verticalMode),
      isRtl: () => Boolean(tabContainer.arrowScrollbox?.isRTLScrollbox),
      timestampFor: (event) => event.timeStamp,
    };
    followWheelGuardPolicy(prefValue, environment);
  }
}

// SessionStore may already be initialized when a restored window starts
// loading chrome. Gecko creates gBrowser during that document's startup.
export function whenTabStripReady(
  doc: Document,
  read: () => NativeTabContainer | undefined,
  attach: (target: NativeTabContainer) => void,
) {
  const target = read();
  if (target) {
    attach(target);
    return;
  }
  const owner = getOwner();
  if (!owner || doc.readyState === "complete") return;
  let retired = false;
  const ready = () => {
    if (retired || doc.readyState !== "complete") return;
    doc.removeEventListener("readystatechange", ready);
    const target = read();
    if (target && !retired) runWithOwner(owner, () => attach(target));
  };
  onCleanup(() => {
    retired = true;
    doc.removeEventListener("readystatechange", ready);
  });
  doc.addEventListener("readystatechange", ready);
}

function resolvePolicy() {
  const host = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/TabStripWheelGuard.sys.mjs",
  ) as typeof import("../../../modules/modules/feature-host/TabStripWheelGuard.sys.mts");
  const window = globalThis as unknown as Window;
  if (!host.usesHostedTabStripWheelGuard(window)) return undefined;
  return (listener: Parameters<typeof host.observeTabStripWheelGuard>[1]) =>
    host.observeTabStripWheelGuard(window, listener);
}

export function followWheelGuardPolicy(
  prefValue: number,
  environment: WheelGuardEnvironment,
  resolve = resolvePolicy,
): void {
  let installed: InstalledWheelGuard | null = null;
  let unsubscribe: (() => void) | undefined;
  let retired = false;
  let revision = 0;

  function stop() {
    retired = true;
    const detach = unsubscribe;
    unsubscribe = undefined;
    const previous = installed;
    installed = null;
    try {
      detach?.();
    } finally {
      previous?.destroy();
    }
  }

  function apply(mode: number) {
    if (retired) return;
    // Native registration and removal can both deliver a newer policy.
    const ticket = ++revision;
    const current = () => !retired && revision === ticket;
    const previous = installed;
    installed = null;
    previous?.destroy();
    if (!current() || !mode) return;
    const next = installWheelGuard(mode, environment, current);
    if (current()) installed = next;
    else next?.destroy();
  }

  // The initial notification may dispose this root before observe returns.
  onCleanup(stop);
  try {
    const observe = resolve();
    if (retired) return;
    if (!observe) {
      apply(prefValue);
      return;
    }
    unsubscribe = observe((policy) =>
      apply(
        policy === null
          ? 0
          : policy === "axis-only"
          ? prefValue & WHEEL_GUARD_AXIS_QUARANTINE
          : prefValue,
      )
    );
    if (retired) stop();
  } catch (error) {
    stop();
    throw error;
  }
}
