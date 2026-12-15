// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertExists, assertThrows } from "@std/assert";
import machineVersions from "../fixtures/channel-machine-versions.json" with {
  type: "json",
};
import { derivePackageVersionMetadata } from "./package_version_metadata.ts";

const stableBase = "12.21.5";
const daylight = {
  schemaVersion: 1,
  flavor: "daylight",
  geckoVersion: "162.0b1",
  buildDate: "2026-12-09",
  snapshotSequence: "456",
  revision: 2,
};

Deno.test("Daylight versions use the package base, separate Gecko beta and display", () => {
  assertEquals(derivePackageVersionMetadata(stableBase, daylight), {
    schemaVersion: 1,
    flavor: "daylight",
    machineVersion: "12.21.5-daylight.456",
    geckoVersion: "162.0b1",
    displayVersion: "Floorp Daylight Snapshot 2026-12-09 (revision 2)",
    buildDate: "2026-12-09",
    snapshotSequence: "456",
    revision: 2,
    windowsProductVersion: [12, 21, 5, 456],
  });
});

Deno.test("Starlight uses the approved epoch independently of the Stable package base", () => {
  const { revision: _revision, ...snapshot } = daylight;
  assertEquals(
    derivePackageVersionMetadata("13.0.0", {
      ...snapshot,
      flavor: "starlight",
      geckoVersion: "162.0",
      snapshotSequence: "123",
    }),
    {
      schemaVersion: 1,
      flavor: "starlight",
      machineVersion: "0.1.0-starlight.123",
      geckoVersion: "162.0",
      displayVersion: "Floorp Starlight Snapshot 2026-12-09",
      buildDate: "2026-12-09",
      snapshotSequence: "123",
      revision: 1,
      windowsProductVersion: [0, 1, 0, 123],
    },
  );
});

Deno.test("Stable preserves its numeric machine and established display composition", () => {
  const result = derivePackageVersionMetadata(stableBase, {
    schemaVersion: 1,
    flavor: "stable",
    geckoVersion: "162.0",
    buildDate: "2026-12-09",
  });
  assertEquals(result.machineVersion, "12.21.5");
  assertEquals(result.displayVersion, "12.21.5@162.0");
  assertEquals(result.windowsProductVersion, [162, 0, 0, 0]);
  assertEquals(result.snapshotSequence, null);
  assertEquals(result.revision, null);
});

Deno.test("snapshot rebuilds keep display attributes and retry the same exact identity", () => {
  const first = derivePackageVersionMetadata(stableBase, daylight);
  assertEquals(derivePackageVersionMetadata(stableBase, daylight), first);
  const respin = derivePackageVersionMetadata(stableBase, {
    ...daylight,
    snapshotSequence: "457",
  });
  assertEquals(respin.displayVersion, first.displayVersion);
  assertEquals(respin.machineVersion, "12.21.5-daylight.457");
  assertEquals(respin.windowsProductVersion, [12, 21, 5, 457]);
});

Deno.test("Windows product version rejects overflow before numeric conversion", () => {
  const maximum = derivePackageVersionMetadata(stableBase, {
    ...daylight,
    snapshotSequence: "65535",
  });
  assertEquals(maximum.windowsProductVersion, [12, 21, 5, 65535]);
  for (const sequence of ["65536", "9007199254740993"]) {
    assertThrows(
      () =>
        derivePackageVersionMetadata(stableBase, {
          ...daylight,
          snapshotSequence: sequence,
        }),
      Error,
      "Windows product version",
    );
  }
  assertThrows(
    () => derivePackageVersionMetadata("65536.1.2", daylight),
    Error,
    "Windows product version",
  );
});

Deno.test("a Daylight base bump resets the fourth Windows version component", () => {
  const change = machineVersions.orderCases.find(({ name }) =>
    name === "Daylight new base resets Windows sequence"
  );
  assertExists(change);
  for (
    const [version, windows] of [
      [change.local, [12, 21, 5, 65535]],
      [change.remote, [12, 22, 0, 1]],
    ] as const
  ) {
    const [base, snapshotSequence] = version.split("-daylight.");
    const packaged = derivePackageVersionMetadata(base, {
      ...daylight,
      snapshotSequence,
    });
    assertEquals(packaged.machineVersion, version);
    assertEquals(packaged.windowsProductVersion, [...windows]);
  }
});

Deno.test("metadata rejects unapproved fields, malformed values and flavor mixing", () => {
  for (
    const [fields, name] of [
      [{ schemaVersion: 2 }, "schemaVersion"],
      [{ flavor: "beta" }, "flavor"],
      [{ extra: true }, "extra"],
      [{ machineVersion: "12.21.9-daylight.1" }, "machineVersion"],
      [{ geckoVersion: "162.0b0" }, "geckoVersion"],
      [{ geckoVersion: "162.0b01" }, "geckoVersion"],
      [{ geckoVersion: "162.0b1\n" }, "geckoVersion"],
      [{ geckoVersion: "12.21.5@162.0b1" }, "geckoVersion"],
      [{ buildDate: "2026-02-30" }, "buildDate"],
      [{ buildDate: "2026-12-09T00:00:00Z" }, "buildDate"],
      [{ snapshotSequence: 456 }, "snapshotSequence"],
      [{ snapshotSequence: "0456" }, "snapshotSequence"],
      [{ snapshotSequence: "0" }, "snapshotSequence"],
      [{ snapshotSequence: "-1" }, "snapshotSequence"],
      [{ revision: 0 }, "revision"],
      [{ revision: "2" }, "revision"],
      [{ flavor: "stable", geckoVersion: "162.0" }, "snapshotSequence"],
    ] as const
  ) {
    assertThrows(
      () =>
        derivePackageVersionMetadata(stableBase, { ...daylight, ...fields }),
      Error,
      name,
    );
  }
  for (const base of ["12.21", "12.021.5", "12.21.5-beta.1"]) {
    assertThrows(
      () => derivePackageVersionMetadata(base, daylight),
      Error,
      "package.json",
    );
  }
  assertThrows(
    () =>
      derivePackageVersionMetadata(stableBase, {
        schemaVersion: 1,
        flavor: "stable",
        buildDate: "2026-12-09",
        geckoVersion: "162.0b1",
      }),
    Error,
    "geckoVersion",
  );
});
