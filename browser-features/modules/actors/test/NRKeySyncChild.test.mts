// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import { NRKeySyncChild } from "../NRKeySyncChild.sys.mts";

function makeChild(): NRKeySyncChild {
  return Object.create(NRKeySyncChild.prototype) as NRKeySyncChild;
}

function testLatestPendingPushIsDeliveredWhenCallbackRegisters(): void {
  const child = makeChild();
  child.receiveMessage({
    name: "NRKeySync:KeysChanged",
    data: [{ id: "key_old" }],
  });
  child.receiveMessage({
    name: "NRKeySync:KeysChanged",
    data: [{ id: "key_new" }],
  });

  const received: unknown[] = [];
  child.NRKeySyncRegisterPushCallback((data) => {
    received.push(JSON.parse(data));
  });

  assertEquals(received.length, 1, "only the latest pending push is delivered");
  assertEquals(
    (received[0] as Array<{ id: string }>)[0]?.id,
    "key_new",
    "the retained snapshot is the newest one",
  );

  child.receiveMessage({
    name: "NRKeySync:KeysChanged",
    data: [{ id: "key_live" }],
  });
  assertEquals(received.length, 2, "later pushes are delivered immediately");
  assertEquals(
    (received[1] as Array<{ id: string }>)[0]?.id,
    "key_live",
    "the live push is not retained",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "latest pending push is delivered when the callback registers",
      fn: testLatestPendingPushIsDeliveredWhenCallbackRegisters,
    },
  ];
  await runTests("NRKeySyncChild.test.mts", tests);
}
