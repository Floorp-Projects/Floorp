// SPDX-License-Identifier: MPL-2.0

import { planLinuxChannelPackage } from "./src/linux_channel_package.ts";

if (import.meta.main) {
  const [flavor, iniFile, expectedBuildId] = Deno.args;
  try {
    if (!flavor || !iniFile || !expectedBuildId || Deno.args.length !== 3) {
      throw new Error(
        "Usage: deno run --allow-read tools/linux-channel-package.ts <flavor> <application.ini> <expected BuildID>",
      );
    }
    const applicationIni = Deno.readTextFileSync(iniFile);
    console.log(
      JSON.stringify(
        planLinuxChannelPackage(flavor, applicationIni, expectedBuildId),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
