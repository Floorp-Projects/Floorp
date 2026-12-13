// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
import { HUB_PANEL_MENU_DEFINITION as menu } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { offlinePackages } from "./feature_host_offline_fixture.ts";
import { signedFindbarPackages } from "./feature_host_signed_republish_acceptance.ts";
import { signedTrialInputs } from "./feature_host_trial_inputs.ts";
import { createHubPanelMenuM3eFixtureBundle } from "./hub_panel_menu_m3e_fixture.ts";

Deno.test("signed trial evidence fixes only four fields for each Findbar input", async () => {
  const { policy, v1, v2 } = await signedFindbarPackages();
  const inputs = await signedTrialInputs(policy, v1.bytes, v2.bytes);
  assertEquals(
    JSON.parse(JSON.stringify(inputs)),
    [v1, v2].map(({ metadata }) => ({
      featureId: policy.featureId,
      version: metadata.version,
      packageSha256: metadata.packageSha256,
      sourceSha256: metadata.sourceSha256,
    })),
  );
  assert(Object.isFrozen(inputs) && inputs.every(Object.isFrozen));
  await assertRejects(
    () => signedTrialInputs(policy, v2.bytes, v1.bytes),
    Error,
    "catalog",
  );
  await assertRejects(
    () => signedTrialInputs(policy, v1.bytes, v1.bytes),
    Error,
    "catalog",
  );
});

Deno.test("HUB evidence preserves the pinned version names and excludes broken signed fixtures", async () => {
  const { hostSchema, hostBuildId, runtimeBuildIds, capabilities } =
    menu.fixtures["hub-menu-v1"].compatibility;
  const { policy, packages } = await createHubPanelMenuM3eFixtureBundle({
    hostSchema,
    hostBuildId,
    runtimeBuildId: runtimeBuildIds[0],
    capabilities,
  });
  const v1 = packages["hub-menu-v1"], v2 = packages["hub-menu-v2"];
  const inputs = await signedTrialInputs(policy, v1.bytes, v2.bytes);
  assertEquals(
    inputs,
    (["hub-menu-v1", "hub-menu-v2"] as const).map((version) => ({
      featureId: menu.featureId,
      version,
      packageSha256: packages[version].packageSha256,
      sourceSha256: menu.fixtures[version].digest,
    })),
  );
  await assertRejects(
    () =>
      signedTrialInputs(policy, v1.bytes, packages["hub-menu-broken"].bytes),
    Error,
    "catalog",
  );
});

Deno.test("offline trial inputs describe supplied fixtures independently of per-boot admission", async () => {
  const { policy, baseline, update, withdrawn, rejected } =
    await offlinePackages();
  const inputs = await signedTrialInputs(policy, baseline.bytes, update.bytes);
  assertEquals(
    inputs,
    [baseline, update].map((item, i) => ({
      featureId: policy.featureId,
      version: i === 0 ? "v1" : "v2",
      packageSha256: item.hash,
      sourceSha256: item.sourceHash,
    })),
  );
  for (const invalid of Object.values(rejected)) {
    await assertRejects(() => signedTrialInputs(policy, invalid, update.bytes));
  }
  await assertRejects(() =>
    signedTrialInputs(withdrawn, baseline.bytes, update.bytes)
  );
});
