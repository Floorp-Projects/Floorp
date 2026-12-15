// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  manualInputEvidence,
  manualPointer,
  manualScenario,
  requireManualOperator,
  syntheticInputEvidence,
  syntheticScenario,
} from "./feature_host_manual_input.ts";

const desk = {
  isolateBack: true,
  terminal: true,
  display: true,
  headless: false,
};
const phases = [
  "baseline",
  "update",
  "rollback",
  "window",
  "update",
  "rollback",
  "window",
  "final",
];
const measurements = () =>
  phases.map((phase) => ({
    phase,
    selectedMs: 4,
    nextTurnMs: 6,
    peerHealthMs: 9,
    peerBytes: 1024,
  }));

Deno.test("UV-25 manual script skips ordinary runs and refuses headless Gecko before listening", async () => {
  const run = new Function(
    "manualInput",
    "Components",
    "Ci",
    "check",
    "return (async()=>{" + manualScenario + "})();",
  );
  await run(false);
  const components = {
    classes: {
      "@mozilla.org/gfx/info;1": {
        getService: () => ({ isHeadless: true }),
      },
    },
  };
  await assertRejects(
    () => run(true, components, {}, assert),
    Error,
    "visible test browser",
  );
});

Deno.test("UV-25 manual input cannot dispatch the synthetic scenario", () => {
  for (
    const input of [
      "synthesizeMouseEvent",
      "sendWheelEvent",
      "holdCandidateStart",
    ]
  ) {
    assert(!manualScenario.includes(input));
    assert(syntheticScenario.includes(input));
  }
  assert(!syntheticScenario.includes("manualInput"));
  assert(!syntheticScenario.includes("physical mouse"));
  assert(!/manual |physical input|operator-reported/i.test(syntheticScenario));
});

Deno.test("UV-25 ignores untrusted, secondary, touch and non-primary presses", () => {
  const press = {
    isTrusted: true,
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
  };
  assert(manualPointer(press));
  for (
    const wrong of [{ isTrusted: false }, { button: 1 }, { isPrimary: false }, {
      pointerType: "touch",
    }]
  ) {
    assert(!manualPointer({ ...press, ...wrong }));
  }
});

Deno.test("UV-25 manual input requires a display, a terminal, the independent peer and two confirmations", () => {
  for (
    const invalid of [{ display: false }, { terminal: false }, {
      headless: true,
    }, { isolateBack: false }]
  ) {
    assertThrows(() =>
      requireManualOperator({ ...desk, ...invalid }, () => true)
    );
  }
  assertThrows(() => requireManualOperator(desk, () => false));
  requireManualOperator(desk, () => true);
  assertThrows(() => manualInputEvidence(measurements(), () => false));
});

Deno.test("UV-25 keeps only bounded durations and memory under an operator declaration", () => {
  const rows = measurements();
  Object.assign(rows[0], {
    coordinates: [1, 2],
    url: "private",
    input: "secret",
  });
  const evidence = manualInputEvidence(rows, () => true);
  assertEquals(evidence.samples, measurements());
  assertEquals(evidence.provenance, "operator-reported local physical mouse");
  assert(!evidence.hardwareVerified);
});

Deno.test("UV-25 rejects missing phases, invalid clocks, slow IPC and memory growth", () => {
  assertThrows(() => manualInputEvidence(measurements().slice(1), () => true));
  for (
    const invalid of [
      { phase: "window" },
      { selectedMs: -1 },
      { selectedMs: 7 },
      { nextTurnMs: NaN },
      { nextTurnMs: 1501 },
      { peerHealthMs: 1501 },
      { peerBytes: 0 },
      { peerBytes: 1025 + 64 * 1024 * 1024 },
    ]
  ) {
    const rows = measurements();
    Object.assign(rows[1], invalid);
    assertThrows(() => manualInputEvidence(rows, () => true));
  }
});

Deno.test("UV-25 wheel measurements require eight clicks and eight separate confirmed phases", () => {
  const wheels = phases.map((phase) => ({
    phase,
    wheelTurnMs: 5,
    operationMs: 300,
    peerHealthMs: 9,
    peerBytes: 1024,
  }));
  const rows: Record<string, unknown>[] = [
    ...measurements(),
    ...wheels.map((r) => ({
      ...r,
      coordinates: [1, 2],
      timeStamp: 10,
      deltaY: 12,
      url: "private",
      input: "secret",
    })),
  ];
  const questions: string[] = [];
  const ask = (message?: string) => {
    questions.push(message ?? "");
    return true;
  };
  requireManualOperator(desk, ask, true);
  const evidence = manualInputEvidence(rows, ask, true);
  assertEquals(questions.length, 2);
  assert(
    questions.every((text) => text.includes("wheel") && text.includes("8")),
  );
  assertEquals(evidence.samples, measurements());
  const synthetic = syntheticInputEvidence(rows);
  assertEquals(synthetic.samples, measurements());
  assertEquals(synthetic.wheelSamples, wheels);
  assertEquals(synthetic.provenance, "Gecko synthetic mouse and wheel events");
  assert(
    !synthetic.hardwareVerified &&
      !JSON.stringify(synthetic).includes("secret"),
  );
  assertThrows(() => syntheticInputEvidence(rows.slice(1)));
  assertThrows(() =>
    syntheticInputEvidence(
      rows.with(-1, { ...rows.at(-1)!, wheelTurnMs: 1501 }),
    )
  );
  assertEquals(evidence.wheelSamples, wheels);
  assert(!evidence.hardwareVerified);
  assertThrows(() => requireManualOperator(desk, () => false, true));
  assertThrows(() => manualInputEvidence(rows, () => false, true));
  assertThrows(() => manualInputEvidence(rows, () => true));
  assertThrows(() => manualInputEvidence(measurements(), () => true, true));
  assertThrows(() => manualInputEvidence(rows.slice(1), () => true, true));
  for (
    const invalid of [
      { phase: "window" },
      { wheelTurnMs: -1 },
      { wheelTurnMs: 1501 },
      { wheelTurnMs: NaN },
      { operationMs: Infinity },
      { operationMs: -1 },
      { peerHealthMs: 1501 },
      { peerBytes: 0 },
      { peerBytes: 1025 + 64 * 1024 * 1024 },
    ]
  ) {
    assertThrows(() =>
      manualInputEvidence(
        rows.with(8, { ...rows[8], ...invalid }),
        () => true,
        true,
      )
    );
  }
  assertThrows(() =>
    manualInputEvidence(
      rows.with(0, { ...measurements()[0], nextTurnMs: 1501 }),
      () => true,
      true,
    )
  );
});

Deno.test("UV-25 wheel waits only on the visible test tab and releases listeners, prompt and deadline", async () => {
  const { manualWheelPrompt } = await import("./feature_host_manual_input.ts");
  const wait = new Function(
    "win",
    "g",
    "other",
    "check",
    manualWheelPrompt + ";return wheelPrompt(1);",
  );
  const listeners = new Set<(event: unknown) => void>();
  const timers = new Set<() => void>();
  let visible = false;
  let focused = true;
  const win = {
    document: {
      visibilityState: "visible",
      hasFocus: () => focused,
      createXULElement: () => ({
        setAttribute() {},
        style: {},
        getBoundingClientRect: () => ({ height: 10 }),
        remove() {
          visible = false;
        },
      }),
      getElementById: () => ({
        append() {
          visible = true;
        },
      }),
    },
    setTimeout(callback: () => void) {
      timers.add(callback);
      return callback;
    },
    clearTimeout(callback: () => void) {
      timers.delete(callback);
    },
  };
  const tab = {
    linkedBrowser: { currentURI: { spec: "about:blank" } },
    addEventListener(type: string, fn: (event: unknown) => void) {
      assertEquals(type, "wheel");
      listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      assertEquals(type, "wheel");
      listeners.delete(fn);
    },
  };
  const g = { selectedTab: tab, visibleTabs: [tab] };
  const send = (changes: Record<string, unknown>) => {
    for (const listener of listeners) {
      listener({
        isTrusted: true,
        deltaX: 0,
        deltaY: -1,
        deltaZ: 0,
        buttons: 0,
        timeStamp: 123,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        composedPath: () => [tab],
        ...changes,
      });
    }
  };
  const clean = () => {
    assert(!visible);
    assertEquals(timers.size, 0);
    assertEquals(listeners.size, 0);
  };
  const result = wait(win, g, tab, assert);
  assert(visible && timers.size === 1 && listeners.size === 1);
  focused = false;
  send({ timeStamp: 1 });
  focused = true;
  for (
    const wrong of [
      { isTrusted: false },
      { buttons: 1 },
      { deltaX: 1 },
      { deltaY: 0 },
      { deltaY: NaN },
      { deltaZ: 1 },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { isMomentum: true },
      { composedPath: () => [] },
    ]
  ) send({ timeStamp: 1, ...wrong });
  send({});
  assertEquals(await result, 123);
  clean();
  const missing = wait(win, g, tab, assert);
  for (const timer of timers) timer();
  await assertRejects(() => missing, Error, "wheel input deadline");
  clean();
  const changed = wait(win, g, tab, assert);
  tab.linkedBrowser.currentURI.spec = "about:robots";
  send({});
  await assertRejects(() => changed, Error, "wheel target changed");
  clean();
});
