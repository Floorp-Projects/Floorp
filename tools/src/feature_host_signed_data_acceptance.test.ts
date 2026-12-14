// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import { signedEditInterruption } from "./feature_host_signed_data_acceptance.ts";

Deno.test("the signed data driver only interrupts at one explicitly requested durable boundary", () => {
  assertEquals(signedEditInterruption([]), null);
  for (
    const phase of [
      "PREPARED",
      "OLD_STOPPED",
      "CANDIDATE_READY",
      "committed_pending_publish",
    ]
  ) {
    const args = ["--interrupt-edit", phase];
    assertEquals(signedEditInterruption(args), phase);
    assertEquals(
      signedEditInterruption([...args, "--unsupported-schema"]),
      phase,
    );
    assertThrows(() => signedEditInterruption(["--unsupported-schema"]));
    assertThrows(() =>
      signedEditInterruption([
        ...args,
        "--unsupported-schema",
        "--unsupported-schema",
      ])
    );
    assertThrows(() =>
      signedEditInterruption([...args, "--unsupported-schema=2"])
    );
    assertThrows(() => signedEditInterruption([phase]));
    assertThrows(() => signedEditInterruption([...args, phase]));
    assertThrows(() => signedEditInterruption(["--profile", phase]));
  }
  for (
    const phase of ["", "old_stopped", "succeeded", "PREPARED ", "CANDIDATE"]
  ) {
    assertThrows(() => signedEditInterruption(["--interrupt-edit", phase]));
  }
});
