// SPDX-License-Identifier: MPL-2.0
import * as path from "@std/path";
import { stagePreviewOutput } from "./experimental_candidate.ts";
import type { validateLocalDaylight } from "./local_daylight.ts";
import { bindDaylightRoute } from "./daylight_route.ts";
import { checked, sha256File } from "./preview_io.ts";

export async function packageDaylight(
  output: string,
  receipt: ReturnType<typeof validateLocalDaylight>,
  prepare: (workspace: string, appRoot: string) => Promise<void>,
  build: (app: string, workspace: string) => Promise<void>,
) {
  const workspace = await Deno.makeTempDir({
    prefix: "floorp-local-daylight-",
  });
  try {
    const appRoot = path.join(workspace, "app");
    await Deno.mkdir(appRoot);
    await prepare(workspace, appRoot);
    const app = path.join(appRoot, "floorp");
    const updateUtils = path.join(app, "modules/UpdateUtils.sys.mjs");
    const routed = bindDaylightRoute(await Deno.readTextFile(updateUtils));
    await Deno.writeTextFile(updateUtils, routed);
    await build(app, workspace);
    const policy = JSON.parse(
      await Deno.readTextFile(path.join(app, "distribution/policies.json")),
    );
    if (policy?.policies?.DisableAppUpdate !== true) {
      throw new Error("Private Daylight requires disabled updates");
    }
    if (await Deno.readTextFile(updateUtils) !== routed) {
      throw new Error("Daylight route changed during packaging");
    }
    const filename = "floorp-daylight-linux-x86_64-private.tar.xz";
    const packaged = path.join(workspace, filename);
    await checked("tar", ["-cJf", packaged, "-C", appRoot, "floorp"]);
    const result = {
      ...receipt,
      archive: { filename, ...await sha256File(packaged) },
    };
    await stagePreviewOutput(output, async (staged) => {
      await Deno.copyFile(packaged, path.join(staged, filename));
      await Deno.writeTextFile(
        path.join(staged, "local-daylight.json"),
        JSON.stringify(result, null, 2) + "\n",
        { createNew: true },
      );
    });
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
}
