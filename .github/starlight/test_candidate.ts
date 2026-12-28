// SPDX-License-Identifier: MPL-2.0
import { assertEquals, assertRejects } from "@std/assert";
import { assembleStarlightPreview } from "../../tools/experimental-candidate.ts";
import { checked } from "../../tools/src/preview_io.ts";

Deno.test("reject a Daylight archive before injecting Starlight", async () => {
  const root = await Deno.makeTempDir();
  const build = "20261209142318";
  try {
    const lock = JSON.parse(
      await Deno.readTextFile(
        new URL("../daylight/beta.json", import.meta.url),
      ),
    );
    await Deno.mkdir(root + "/floorp");
    await Deno.writeTextFile(
      root + "/floorp/application.ini",
      [
        "[App]",
        "Name=Floorp",
        "Vendor=Ablaze",
        "Profile=Floorp-Daylight",
        "RemotingName=floorp-daylight",
        "BuildID=" + build,
        "Version=" + lock.version,
      ].join("\n"),
    );
    const archive = root + "/runtime.tar.xz";
    await checked("tar", ["-cJf", archive, "-C", root, "floorp"]);
    await assertRejects(
      () =>
        assembleStarlightPreview(
          archive,
          build,
          "019afa12-3456-7123-8123-0123456789ab",
          "4",
          root,
          root + "/out",
        ),
      Error,
      "wrong Profile",
    );
    await assertRejects(() => Deno.lstat(root + "/out"), Deno.errors.NotFound);
    assertEquals(
      (await Deno.stat(root + "/product/floorp/application.ini")).isFile,
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
