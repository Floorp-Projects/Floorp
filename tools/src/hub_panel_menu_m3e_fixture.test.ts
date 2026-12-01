// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";
import { HUB_PANEL_MENU_FIXTURES } from "../../browser-features/modules/modules/feature-host/HubPanelMenuFixtures.sys.mts";
import { verifySignedFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { createHubPanelMenuM3eFixtureBundle } from "./hub_panel_menu_m3e_fixture.ts";

Deno.test("signed HUB menu packages contain the exact pinned authoring files", async () => {
  const { policy, packages } = await createHubPanelMenuM3eFixtureBundle({
    hostSchema: 2,
    hostBuildId: "m0-schema-2",
    runtimeBuildId: "test-runtime",
    capabilities: ["app-menu"],
  });
  const directory = new URL(
    "../../browser-features/packages/hub-panel-menu/",
    import.meta.url,
  );
  const releases = [
    ["hub-menu-v1", "v1.js.txt", 1],
    ["hub-menu-v2", "v2.js.txt", 2],
    ["hub-menu-broken", "test/broken.js.txt", 3],
  ] as const;
  for (const [version, filename, sequence] of releases) {
    const sourceBytes = await Deno.readFile(new URL(filename, directory));
    const verified = await verifySignedFeaturePackage(
      packages[version].bytes,
      policy,
    );
    const fixture = HUB_PANEL_MENU_FIXTURES[version];
    assertEquals(new TextEncoder().encode(verified.source), sourceBytes);
    assertEquals(verified.source, fixture.source);
    assertEquals(verified.manifest.sourceSha256, fixture.digest);
    assertEquals(verified.manifest.version, version);
    assertEquals(verified.manifest.releaseSequence, sequence);
  }
});
