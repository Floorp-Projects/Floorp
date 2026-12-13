// SPDX-License-Identifier: MPL-2.0

// FH-R01/05/06, UV-02/07. This exercises real child processes and a synthetic
// parent. It does not exercise Gecko input, browser UI or profile restoration.
import { strict as assert } from "node:assert";
import { FeatureProcessProbe } from "./feature_host_process_probe.ts";

async function assertKilled(status: Promise<Deno.CommandStatus>) {
  const { success, signal } = await status;
  assert.equal(success, false);
  if (Deno.build.os !== "windows") assert.equal(signal, "SIGKILL");
}

Deno.test("an unresponsive Feature cannot block parent work or publish across restarts", async () => {
  const core = new FeatureProcessProbe();
  const first = await core.start();
  let delayed: () => boolean;
  try {
    assert.notEqual(first.pid, Deno.pid);
    assert.equal(core.placement, "top");
    await first.ping();
    delayed = await first.prepareDefault();
    await first.stall();
    // The parent must service an independent control message before the
    // watchdog kills the blocked child. A timeout alone cannot pass this.
    const { port1, port2 } = new MessageChannel();
    try {
      const monitoring = assert.rejects(first.ping(), /heartbeat deadline/);
      const inspected = new Promise<FeatureProcessProbe["placement"]>(
        (resolve) => {
          port1.onmessage = () => resolve(core.placement);
          port2.postMessage("inspect");
        },
      );
      const result = await Promise.race([inspected, monitoring]);
      await monitoring;
      assert.equal(result, "top");
    } finally {
      port1.close();
      port2.close();
    }
    assert.equal(core.placement, null);
    await assertKilled(first.status);
  } finally {
    await first.stop();
  }
  const next = await core.start();
  try {
    assert.equal(core.placement, "top");
    await assert.rejects(first.ping(), /retired/);
    assert.equal(delayed(), false);
    assert.equal(core.placement, "top");
    assert.equal((await next.prepareDefault())(), true);
    assert.equal(core.placement, "browser-default");
  } finally {
    await next.stop();
  }
  assert.equal(core.placement, null);
});

Deno.test("unexpected Feature exit revokes the policy without another request", async () => {
  const core = new FeatureProcessProbe();
  const feature = await core.start();
  try {
    assert.equal(core.placement, "top");
    const delayed = await feature.prepareDefault();
    await feature.exit();
    assert.equal((await feature.status).code, 23);
    assert.equal(core.placement, null);
    assert.equal(delayed(), false);
  } finally {
    await feature.stop();
  }
});

Deno.test("a disconnected Feature is revoked and reaped even while alive", async () => {
  const core = new FeatureProcessProbe();
  const feature = await core.start();
  try {
    assert.equal(core.placement, "top");
    await assert.rejects(feature.disconnect(), /disconnected/);
    assert.equal(core.placement, null);
    await assertKilled(feature.status);
  } finally {
    await feature.stop();
  }
});
