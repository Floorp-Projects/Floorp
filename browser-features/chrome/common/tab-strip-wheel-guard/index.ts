// SPDX-License-Identifier: MPL-2.0

import {
  noraComponent,
  NoraComponentBase,
} from "#features-chrome/utils/base.ts";
import { onCleanup } from "solid-js";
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
): InstalledWheelGuard | null {
  const mode = prefValue & WHEEL_GUARD_SUPPORTED_MASK;
  if (mode === 0) {
    return null;
  }

  let state = emptyWheelGuardState();
  let destroyed = false;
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
    if (destroyed || !(event instanceof WheelEvent)) {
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
    if (destroyed) return;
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
    globalObject.__floorpWheelGuard = readout;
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

    const tabContainer = globalThis.gBrowser
      ?.tabContainer as NativeTabContainer | undefined;
    if (!tabContainer) {
      return;
    }
    const globalObject = globalThis as unknown as WheelGuardGlobalObject;
    const environment: WheelGuardEnvironment = {
      target: tabContainer,
      globalObject,
      isOverflowing: () => Boolean(tabContainer.arrowScrollbox?.overflowing),
      isVerticalTabStrip: () => Boolean(tabContainer.verticalMode),
      isRtl: () => Boolean(tabContainer.arrowScrollbox?.isRTLScrollbox),
      timestampFor: (event) => event.timeStamp,
    };
    const host = ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/TabStripWheelGuard.sys.mjs",
    ) as typeof import("../../../modules/modules/feature-host/TabStripWheelGuard.sys.mts");
    const window = globalThis as unknown as Window;
    let installed: InstalledWheelGuard | null = null;
    let unsubscribe: (() => void) | undefined;
    if (host.usesHostedTabStripWheelGuard(window)) {
      unsubscribe = host.observeTabStripWheelGuard(window, (policy) => {
        installed?.destroy();
        installed = installWheelGuard(
          policy === null
            ? 0
            : policy === "axis-only"
            ? prefValue & WHEEL_GUARD_AXIS_QUARANTINE
            : prefValue,
          environment,
        );
      });
    } else {
      installed = installWheelGuard(prefValue, environment);
    }
    onCleanup(() => {
      try {
        unsubscribe?.();
      } finally {
        installed?.destroy();
      }
    });
  }
}
