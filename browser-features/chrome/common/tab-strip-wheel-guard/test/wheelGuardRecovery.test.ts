// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import type { TabStripWheelGuardPolicy } from "../../../../modules/modules/feature-host/TabStripWheelGuard.sys.mts";
import {
  followWheelGuardPolicy,
  installWheelGuard,
  whenTabStripReady,
} from "../index.ts";
import type { WheelGuardEnvironment } from "../types.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

function fixture() {
  const target = new EventTarget();
  const environment: WheelGuardEnvironment = {
    target,
    globalObject: {},
    isOverflowing: () => true,
    isVerticalTabStrip: () => false,
    isRtl: () => false,
    timestampFor: () => 1,
  };
  const dispatch = (deltaX: number, deltaY: number) =>
    target.dispatchEvent(
      new WheelEvent("wheel", {
        deltaX,
        deltaY,
        cancelable: true,
      }),
    );
  return { target, environment, dispatch };
}

function requireFailure(run: () => void) {
  try {
    run();
  } catch (error) {
    assert(
      error instanceof Error && error.message === "injected",
      "failure reaches the owner",
    );
    return;
  }
  throw new Error("unconfirmed cleanup looked successful");
}

function partialInstall(stage: "listen" | "publish") {
  const { target, environment, dispatch } = fixture();
  let removals = 0;
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = (...args) => {
    Reflect.apply(add, target, args);
    if (stage === "listen") throw new Error("injected");
  };
  target.removeEventListener = (...args) => {
    removals++;
    remove(...args);
  };
  if (stage === "publish") {
    Object.defineProperty(environment.globalObject, "__floorpWheelGuard", {
      set() {
        throw new Error("injected");
      },
    });
  }
  requireFailure(() => installWheelGuard(1, environment));
  assertEquals(removals, 1, "reverse the real registration");
  assert(
    dispatch(9, 0) && dispatch(0, 8),
    "partial setup cannot consume a wheel event",
  );
}

function failedRemoval() {
  const { target, environment, dispatch } = fixture();
  const initial = installWheelGuard(1, environment)!;
  assert(dispatch(9, 0), "first horizontal event passed");
  const remove = target.removeEventListener;
  target.removeEventListener = () => {
    throw new Error("injected");
  };
  requireFailure(initial.destroy);
  target.removeEventListener = remove;
  assert(
    !environment.globalObject.__floorpWheelGuard,
    "readout released despite listener failure",
  );
  assert(dispatch(0, 8), "retired listener cannot prevent default");
  assertEquals(initial.readout.axisDropped, 0, "retired state is inert");
  const current = installWheelGuard(1, environment)!;
  try {
    assert(
      dispatch(9, 0) && !dispatch(0, 8),
      "new owner alone can consume the event",
    );
    assertEquals(initial.readout.passed, 1, "old counters no longer advance");
    assertEquals(
      current.readout.axisDropped,
      1,
      "exactly one current decision",
    );
  } finally {
    current.destroy();
  }
}

function stopInsideInput() {
  const { environment, dispatch } = fixture();
  const guard = installWheelGuard(1, environment)!;
  assert(dispatch(9, 0), "horizontal event passed");
  environment.timestampFor = () => {
    guard.destroy();
    return 2;
  };
  assert(dispatch(0, 8), "stop during input prevents the old decision");
  assertEquals(guard.readout.axisDropped, 0, "no decision after stop");
  assertEquals(guard.readout.passed, 1, "no counter update after stop");
}

function stillAttached() {
  const { target, environment, dispatch } = fixture();
  const guard = installWheelGuard(1, environment)!;
  const remove = target.removeEventListener;
  target.removeEventListener = () => {
    throw new Error("injected");
  };
  requireFailure(guard.destroy);
  target.removeEventListener = remove;
  assert(
    dispatch(9, 0) && dispatch(0, 8),
    "no input consumed by a retired listener",
  );
  assertEquals(guard.readout.lastDecision, null, "no late decision");
}

function interruptBinding(
  at:
    | "resolve"
    | "legacy"
    | "add"
    | "withdraw"
    | "replace"
    | "observe"
    | "throw"
    | "release",
) {
  const { target, environment, dispatch } = fixture();
  let releaseCount = 0;
  let adds = 0;
  let removes = 0;
  let stop!: () => void;
  let notify!: (policy: TabStripWheelGuardPolicy | null) => void;
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.removeEventListener = (...args) => {
    removes++;
    remove(...args);
  };
  target.addEventListener = (...args) => {
    adds++;
    Reflect.apply(add, target, args);
    if (adds !== 1) return;
    if (at === "legacy" || at === "add") stop();
    if (at === "withdraw") notify(null);
    if (at === "replace") notify("axis-only");
    if (at === "add" || at === "legacy" || at === "withdraw") {
      assert(
        dispatch(9, 0) && dispatch(0, 8),
        "no input while installation is retiring",
      );
    }
  };
  const mount = () =>
    createRoot((dispose) => {
      stop = dispose;
      followWheelGuardPolicy(3, environment, () => {
        if (at === "resolve") stop();
        if (at === "legacy") return undefined;
        return (listener) => {
          notify = listener;
          notify("user-setting");
          if (at === "observe") stop();
          if (at === "throw") throw new Error("injected");
          return () => {
            releaseCount++;
            notify("user-setting");
            if (at === "release") throw new Error("injected");
          };
        };
      });
    });
  try {
    if (at === "throw") requireFailure(mount);
    else mount();
    if (at === "release") requireFailure(stop);
    if (at === "withdraw" || at === "replace") {
      if (at === "withdraw") {
        assert(
          !environment.globalObject.__floorpWheelGuard,
          "nested withdrawal stays effective",
        );
        assert(dispatch(9, 0) && dispatch(0, 8), "no guard after withdrawal");
        notify("axis-only");
      }
      const readout = environment.globalObject.__floorpWheelGuard;
      assertEquals(readout?.mode, 1, "only replacement is visible");
      assert(dispatch(9, 0) && !dispatch(0, 8), "current guard handles input");
      assertEquals(readout?.axisDropped, 1, "replacement receives the event");
      assertEquals(adds - removes, 1, "single live listener");
      stop();
    }
    const registrations = adds;
    notify?.("user-setting");
    assertEquals(adds, registrations, "retired observer cannot attach");
    assertEquals(
      adds,
      at === "resolve" ? 0 : at === "withdraw" || at === "replace" ? 2 : 1,
      "no extra registration",
    );
    assertEquals(removes, adds, "all native listeners released");
    assert(
      !environment.globalObject.__floorpWheelGuard,
      "retired readout removed",
    );
    assert(
      dispatch(9, 0) && dispatch(0, 8),
      "retired binding cannot consume input",
    );
  } finally {
    stop();
  }
  assertEquals(
    releaseCount,
    ["legacy", "resolve", "throw"].includes(at) ? 0 : 1,
    "one release per returned subscription",
  );
}

function restoredStrip(retireEarly: boolean) {
  const { environment, target, dispatch } = fixture();
  const doc = Object.assign(new EventTarget(), { readyState: "loading" });
  let available = false;
  let attachments = 0;
  const dispose = createRoot((dispose) => {
    whenTabStripReady(
      doc as unknown as Document,
      () => available ? target : undefined,
      (strip) => {
        attachments++;
        assert(strip === target, "restored strip");
        followWheelGuardPolicy(3, environment, () => undefined);
      },
    );
    return dispose;
  });
  if (retireEarly) dispose();
  doc.readyState = "interactive";
  doc.dispatchEvent(new Event("readystatechange"));
  available = true;
  doc.readyState = "complete";
  doc.dispatchEvent(new Event("readystatechange"));
  doc.dispatchEvent(new Event("readystatechange"));
  assertEquals(attachments, retireEarly ? 0 : 1, "one live attachment");
  const readout = environment.globalObject.__floorpWheelGuard;
  dispatch(0, 1);
  assertEquals(!!readout, !retireEarly, "guard belongs to original root");
  if (!retireEarly) dispose();
  assert(
    !environment.globalObject.__floorpWheelGuard,
    "unpublished on disposal",
  );
}

export async function runAllTests(): Promise<void> {
  const stages = [
    "resolve",
    "legacy",
    "add",
    "withdraw",
    "replace",
    "observe",
    "throw",
    "release",
  ] as const;
  await runTests("wheelGuardRecovery.test.ts", [
    {
      name: "late restored strip uses the original owner",
      fn: () => restoredStrip(false),
    },
    {
      name: "closed window does not bind a late strip",
      fn: () => restoredStrip(true),
    },
    { name: "stale callback alone cannot cancel input", fn: stillAttached },
    {
      name: "registration interrupted after native add",
      fn: () => partialInstall("listen"),
    },
    { name: "readout publication throws", fn: () => partialInstall("publish") },
    { name: "retained listener is inert on failed removal", fn: failedRemoval },
    { name: "retirement during event delivery", fn: stopInsideInput },
    ...stages.map((at) => ({
      name: "binding lifetime during " + at,
      fn: () => interruptBinding(at),
    })),
  ]);
}
