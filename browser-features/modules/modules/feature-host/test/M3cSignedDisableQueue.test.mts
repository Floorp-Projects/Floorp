// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import {
  assert,
  assertEquals,
  assertFacadeRejects,
  hostModule,
  readJournal,
  removeTestRoots,
  signedModule,
  signedPackage,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";

export async function testSignedDisableQueue(): Promise<void> {
  const id = testId();
  const featureId = "m3c-stop-test";
  const fixture = await signedPackage({ featureId });
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    fixture.authorization,
    { excludeWindowsForTests: true },
  );
  try {
    const revision = () => Number(host.diagnostics().revision);
    const pkg = await host.stage(fixture.bytes);
    await host.install("install", revision(), pkg.packageSha256);
    assertEquals(
      (await host.enable("enable", revision())).status,
      "succeeded",
      "active",
    );
    const before = revision();
    const evaluations = hostModule.m0PayloadEvaluationsForTests();
    const done: string[] = [];
    const stages = Array.from(
      { length: 16 },
      (_, index) =>
        host.stage(fixture.bytes).then(() => done.push(String(index))),
    );
    const stop = host.disable("stop", before).then((outcome) => {
      done.push("stop");
      return outcome;
    });
    const results = Promise.all([...stages, stop]);
    await Promise.all([
      results,
      assertFacadeRejects(host.disable("overflow", before), "busy"),
    ]);
    assertEquals((await stop).status, "succeeded", "stop admitted");
    assert(done.indexOf("stop") <= 1, "stop bypasses the staging backlog");
    assertEquals(
      (await host.disable("stop", before)).status,
      "succeeded",
      "exact replay",
    );
    assertEquals(revision(), before + 2, "one disable only");
    assertEquals(
      (await readJournal(id, featureId)).lifecycle.desiredEnabled,
      false,
      "durably disabled",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations,
      "no evaluation",
    );
  } finally {
    await host.close();
    await removeTestRoots(id);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedDisableQueue.test.mts", [{
    name: "signed disable remains available at staging capacity",
    fn: testSignedDisableQueue,
  }]);
}
