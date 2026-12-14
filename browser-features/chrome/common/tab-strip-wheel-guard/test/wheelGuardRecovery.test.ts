// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { installWheelGuard } from "../index.ts";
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

export async function runAllTests(): Promise<void> {
  await runTests("wheelGuardRecovery.test.ts", [
    { name: "stale callback alone cannot cancel input", fn: stillAttached },
    {
      name: "registration interrupted after native add",
      fn: () => partialInstall("listen"),
    },
    { name: "readout publication throws", fn: () => partialInstall("publish") },
    { name: "retained listener is inert on failed removal", fn: failedRemoval },
    { name: "retirement during event delivery", fn: stopInsideInput },
  ]);
}
