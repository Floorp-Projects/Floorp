// SPDX-License-Identifier: MPL-2.0
import { assertEquals, assertThrows } from "@std/assert";
import { validateLocalDaylight } from "./local_daylight.ts";

const pin = {
  schema: "local-daylight-linux-v1",
  floorpSha: "a".repeat(40),
  runtimeSha: "b".repeat(40),
  runtimeTree: "c".repeat(40),
  upstreamSha: "d".repeat(40),
  upstreamTree: "e".repeat(40),
  train: "beta",
  flavor: "daylight",
  target: "Linux/x86_64",
  buildId: "20261214151500",
  buildId2: "019afa12-3456-7123-8123-0123456789ab",
  geckoVersion: "163.0",
  displayVersion: "163.0b5",
  snapshotSequence: "26",
  archiveSha256: "a".repeat(64),
};
const source = {
  schema_version: 1,
  runtime_commit: pin.runtimeSha,
  upstream: {
    repository: "mozilla-firefox/firefox",
    tracking_ref: "refs/heads/beta",
    commit: pin.upstreamSha,
    tree: pin.upstreamTree,
    version: pin.geckoVersion,
    display_version: pin.displayVersion,
  },
};
function verify(change = {}, actual = source, archive = pin.archiveSha256) {
  return validateLocalDaylight(
    { ...pin, ...change },
    actual,
    pin.floorpSha,
    pin.runtimeTree,
    archive,
    "12.21.5",
  );
}
Deno.test("local Daylight binds beta inputs and never grants publication or update authority", () => {
  const result = verify();
  assertEquals(result.version.machineVersion, "12.21.5-daylight.26");
  assertEquals(result.publicationAuthorized, false);
  assertEquals(result.updateWriterEligible, false);
  assertEquals(result.qualification, "local-linux-raw-unsigned");
});
Deno.test("local Daylight rejects wrong product, version, platform or checkout", () => {
  for (
    const change of [
      { flavor: "stable" },
      { flavor: "starlight" },
      { train: "release" },
      { floorpSha: pin.runtimeSha },
      { runtimeTree: pin.runtimeSha },
      { runtimeSha: pin.floorpSha },
      { target: "Linux/aarch64" },
      { target: "WINNT/x86_64" },
      { snapshotSequence: "01" },
      { displayVersion: "163.0" },
      { buildId2: "invalid" },
      { publicationAuthorized: true },
      { geckoVersion: "163.0b5" },
      { upstreamTree: "0".repeat(40) },
    ]
  ) {
    assertThrows(() => verify(change));
  }
});
Deno.test("local Daylight rejects mixed provenance and changed Runtime bytes", () => {
  for (
    const change of [
      { tracking_ref: "refs/heads/release" },
      { commit: pin.runtimeSha },
      { tree: pin.runtimeTree },
      { display_version: "163.0b4" },
      { repository: "other/firefox" },
    ]
  ) {
    assertThrows(() =>
      verify({}, { ...source, upstream: { ...source.upstream, ...change } })
    );
  }
  assertThrows(() => verify({}, source, "b".repeat(64)));
});
Deno.test("Daylight keeps the INI version separate from the beta CLI version", () => {
  const result = verify();
  assertEquals(result.geckoVersion, "163.0");
  assertEquals(result.displayVersion, "163.0b5");
});

Deno.test({
  name:
    "private Daylight stages the routed archive only after build verification",
  ignore: Deno.build.os !== "linux" ||
    (await Deno.permissions.query({ name: "run", command: "tar" })).state !==
      "granted",
  async fn() {
    const { packageDaylight } = await import("./daylight_package.ts");
    const { checked, sha256File } = await import("./preview_io.ts");
    const { assertRejects } = await import("@std/assert");
    const root = await Deno.makeTempDir();
    let temp = "";
    const out = root + "/out";
    const run = (mode: string) =>
      packageDaylight(out, verify(), async (workspace, appRoot) => {
        temp = workspace;
        if (mode === "prepare") throw new Error("prepare failed");
        await Deno.mkdir(appRoot + "/floorp/modules", { recursive: true });
        await Deno.writeTextFile(
          appRoot + "/floorp/modules/UpdateUtils.sys.mjs",
          'case "NORA_UPDATE_HOST": replacement = `REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER`.trim(); break;',
        );
      }, async (app) => {
        if (mode === "build") throw new Error("build failed");
        await Deno.mkdir(app + "/distribution");
        await Deno.writeTextFile(
          app + "/distribution/policies.json",
          JSON.stringify({
            policies: { DisableAppUpdate: mode !== "enabled" },
          }),
        );
        if (mode === "changed") {
          await Deno.writeTextFile(
            app + "/modules/UpdateUtils.sys.mjs",
            "unexpected",
          );
        }
      });
    try {
      for (
        const [mode, reason] of Object.entries({
          changed: "route changed",
          enabled: "disabled updates",
          prepare: "prepare failed",
          build: "build failed",
        })
      ) {
        await assertRejects(
          () => run(mode),
          Error,
          reason,
        );
        for (const file of [out, temp]) {
          await assertRejects(() => Deno.stat(file), Deno.errors.NotFound);
        }
      }
      await run("ok");
      const original = await Deno.readTextFile(out + "/local-daylight.json");
      await assertRejects(() => run("ok"), Deno.errors.AlreadyExists);
      assertEquals(
        await Deno.readTextFile(out + "/local-daylight.json"),
        original,
      );
      await assertRejects(() => Deno.stat(temp), Deno.errors.NotFound);
      const result = JSON.parse(
        await Deno.readTextFile(out + "/local-daylight.json"),
      );
      assertEquals(result.publicationAuthorized, false);
      assertEquals(result.updateWriterEligible, false);
      const filename = "floorp-daylight-linux-x86_64-private.tar.xz";
      const archive = out + "/" + filename;
      assertEquals(result.archive, { filename, ...await sha256File(archive) });
      const read = (file: string) =>
        checked("tar", ["-xJOf", archive, "floorp/" + file]);
      assertEquals(
        (await read("modules/UpdateUtils.sys.mjs")).includes(
          "updates.floorp.app/browser/daylight/",
        ),
        true,
      );
      assertEquals(
        JSON.parse(await read("distribution/policies.json")).policies
          .DisableAppUpdate,
        true,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
