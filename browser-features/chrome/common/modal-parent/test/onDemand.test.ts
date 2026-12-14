// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import ModalParent from "../index.ts";
import {
  type ModalActorLike,
  type ModalManager,
  probeModalChildAlive,
} from "../modalManager.tsx";

function frame() {
  return document.getElementById("modal-child-browser") as
    | (Element & {
      browsingContext?: {
        currentWindowGlobal?: {
          osPid: number;
          getActor(name: string): ModalActorLike;
        };
      };
    })
    | null;
}

async function testFirstUse() {
  const parent = ModalParent.getInstance();
  const manager =
    (parent as unknown as { modalManager: ModalManager }).modalManager;
  assert(
    document.getElementById("modal-parent-container")?.isConnected === true,
    "host container exists",
  );
  assertEquals(frame(), null, "unused windows never create a modal browser");
  let callbacks = 0;
  const show = (title: string) =>
    parent.showNoraModal(
      { title, forms: [] },
      { width: 440, height: 300 },
      () => {
        callbacks++;
      },
    );
  async function waitForActiveChild() {
    const id = manager.getActiveRequestIdentity();
    if (!id) throw new Error("No active request at startup");
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      assertEquals(
        manager.getActiveRequestIdentity()?.requestId,
        id.requestId,
        "active identity during actor startup",
      );
      const child = frame()?.browsingContext?.currentWindowGlobal;
      let actor: ModalActorLike | undefined;
      try {
        actor = child?.getActor("NRChromeModal");
      } catch { /* initial blank document */ }
      if (
        child && actor &&
        await probeModalChildAlive(actor, id, 1000) === "alive"
      ) {
        assert(
          child.osPid > 0 && child.osPid !== Services.appinfo.processID,
          "remote dialog actor",
        );
        return id;
      }
      await new Promise<void>((resolve) =>
        globalThis.requestAnimationFrame(() => resolve())
      );
    }
    throw new Error("Dialog actor never reported the current request ready");
  }
  try {
    const first = show("cancel before first render");
    const firstId = manager.getActiveRequestIdentity();
    assert(firstId !== null, "initial request exists before the first load");
    parent.hideNoraModal();
    assertEquals(await first, null, "cancel pending child");
    const second = show("first visible dialog");
    const secondId = await waitForActiveChild();
    assert(
      secondId.requestId !== firstId?.requestId,
      "late readiness cannot reuse the first request",
    );
    parent.hideNoraModal();
    assertEquals(await second, null, "close the active child");
    const third = show("warm dialog");
    const thirdId = await waitForActiveChild();
    assert(thirdId.epoch > secondId.epoch, "warm request advances epoch");
    assertEquals(
      document.querySelectorAll("#modal-child-browser").length,
      1,
      "one child per window",
    );
    parent.hideNoraModal();
    assertEquals(await third, null, "warm close");
    assertEquals(callbacks, 3, "exactly one callback per request");
    assertEquals(manager.getActiveRequestIdentity(), null, "no stale request");
  } finally {
    parent.hideNoraModal();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("onDemand.test.ts", [{
    name: "first use, early cancel and reuse reach a real remote dialog",
    fn: testFirstUse,
  }]);
}
