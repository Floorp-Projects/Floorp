// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { planLinuxChannelPackage } from "./linux_channel_package.ts";

const buildId = "20261208175451";

function applicationIni(profile: string, remote: string) {
  return [
    "; Runtime packaging data",
    "[App]",
    "Name=Floorp",
    "Vendor=Ablaze",
    `BuildID=${buildId}`,
    `Profile=${profile}`,
    `RemotingName=${remote}`,
    "[Gecko]",
    "MinVersion=162.0",
  ].join("\r\n");
}

Deno.test("the deployed Stable package stays on its existing DEB path and entry points", () => {
  const stable = planLinuxChannelPackage(
    "stable",
    applicationIni("Floorp", "floorp"),
    buildId,
  );
  assertEquals(stable.packageName, "floorp");
  assertEquals(stable.installDirectory, "/usr/lib/floorp");
  assertEquals(stable.command, "/usr/bin/floorp");
  assertEquals(stable.debLauncher, "/usr/lib/floorp/firefox");
  assertEquals(stable.desktopId, "floorp.desktop");
  assertEquals(stable.desktopIconName, "floorp");
  assertEquals(stable.wmClass, "floorp");
  assertEquals(stable.dbusInterface, "org.mozilla.floorp");
  assertEquals(stable.files, []);
});

Deno.test("each snapshot binds one package, installer directory, desktop entry, icon and D-Bus name", () => {
  for (
    const [flavor, label] of [["daylight", "Daylight"], [
      "starlight",
      "Starlight",
    ]]
  ) {
    const slug = `floorp-${flavor}`;
    const profile = `Floorp-${label}`;
    const plan = planLinuxChannelPackage(
      flavor,
      applicationIni(profile, slug),
      buildId,
    );
    assertEquals(plan.packageName, slug);
    assertEquals(plan.installDirectory, `/usr/lib/${slug}`);
    assertEquals(plan.command, `/usr/bin/${slug}`);
    assertEquals(plan.debLauncher, `/usr/lib/${slug}/firefox`);
    assertEquals(plan.runtimeExecutable, `/usr/lib/${slug}/floorp`);
    assertEquals(plan.desktopId, `${slug}.desktop`);
    assertEquals(plan.desktopIconName, slug);
    assertEquals(plan.wmClass, slug);
    assertEquals(plan.runtimeProfile, profile);
    assertEquals(plan.dbusInterface, `org.mozilla.floorp_${flavor}`);
    assertEquals(plan.dbusObjectPath, `/org/mozilla/floorp_${flavor}/Remote`);
    assertEquals(plan.files.map(({ path }) => path), [
      "templates/floorp.desktop",
      "runtime/firefox",
      `runtime/${slug}`,
      "templates/postinst.in",
      "templates/prerm.in",
    ]);

    const [desktop, debLauncher, tarLauncher] = plan.files;
    for (const script of plan.files.slice(3)) {
      assertEquals(script.content, "#!/bin/sh -e\nexit 0\n");
      assertEquals(script.mode, 0o755);
    }
    assertEquals(desktop.mode, 0o644);
    assertEquals(debLauncher.mode, 0o755);
    assertEquals(tarLauncher.mode, 0o755);
    assert(desktop.content.includes(`Name=Floorp ${label}\n`));
    assert(desktop.content.includes(`Exec=/usr/bin/${slug} %u\n`));
    assert(
      desktop.content.includes(`Exec=/usr/bin/${slug} --private-window %u\n`),
    );
    assert(desktop.content.includes("DBusActivatable=false\n"));
    assert(desktop.content.includes(`StartupWMClass=${slug}\n`));
    assert(
      debLauncher.content.includes(`MOZ_DBUS_APP_NAME=floorp_${flavor}\n`),
    );
    assert(debLauncher.content.includes('exec "${target%/*}/floorp" "$@"'));
    const mime = desktop.content.split("\n").find((line) =>
      line.startsWith("MimeType=")
    )?.slice("MimeType=".length).split(";");
    for (
      const type of [
        "image/svg+xml",
        "image/webp",
        "application/json",
        "audio/ogg",
        "video/webm",
      ]
    ) {
      assert(mime?.includes(type));
    }
    assert(
      debLauncher.content.includes(
        `export MOZ_APP_LAUNCHER=/usr/bin/${slug}\n`,
      ),
    );
    assert(tarLauncher.content.includes('export MOZ_APP_LAUNCHER="$target"'));
  }
});

Deno.test("wrong or ambiguous Runtime identity is rejected before rendering any overlay", () => {
  const stableIni = applicationIni("Floorp", "floorp");
  const daylightIni = applicationIni("Floorp-Daylight", "floorp-daylight");
  assertThrows(
    () => planLinuxChannelPackage("beta", stableIni, buildId),
    Error,
    "flavor",
  );
  assertThrows(
    () => planLinuxChannelPackage("daylight", stableIni, buildId),
    Error,
    "Profile",
  );
  assertThrows(
    () => planLinuxChannelPackage("starlight", daylightIni, buildId),
    Error,
    "Profile",
  );
  assertThrows(
    () =>
      planLinuxChannelPackage(
        "daylight",
        daylightIni.replace(
          "RemotingName=floorp-daylight",
          "RemotingName=floorp",
        ),
        buildId,
      ),
    Error,
    "RemotingName",
  );
  assertThrows(
    () => planLinuxChannelPackage("daylight", daylightIni, "20261209175451"),
    Error,
    "BuildID",
  );
  assertThrows(
    () =>
      planLinuxChannelPackage(
        "daylight",
        daylightIni.replace("Name=Floorp", "Name=Floorp\nName=Another"),
        buildId,
      ),
    Error,
    "Duplicate",
  );
});
