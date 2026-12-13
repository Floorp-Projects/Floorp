// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  manualInputEvidence,
  manualPointer,
  manualScenario,
  requireManualOperator,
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
