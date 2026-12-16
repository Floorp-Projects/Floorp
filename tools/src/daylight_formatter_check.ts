// SPDX-License-Identifier: MPL-2.0
// CI verifies the pinned module digest before running this isolated formatter.
import { strict as assert } from "node:assert";
const source = await Deno.readTextFile(Deno.args[0]);
const body =
  source.split("  async formatUpdateURL(url) {")[1].split("\n  },")[0];
const format = new Function(
  "Services",
  "url",
  "return (async () => {" + body + "})();",
);
const targets = [
  "Linux/x86_64",
  "Linux/aarch64",
  "Darwin/x86_64",
  "Darwin/aarch64",
  "WINNT/x86_64",
];
for (
  const target of [...targets, "WINNT/aarch64", "Android/aarch64", "Linux/x86"]
) {
  const [OS, arch] = target.split("/");
  const appinfo = {
    OS,
    XPCOMABI: arch + (OS === "WINNT" ? "-msvc" : "-gcc3"),
    name: "A/B",
  };
  for (const UpdateChannel of ["daylight", "beta", "release", "starlight"]) {
    const invoke = (url: string) =>
      format.call(
        { UpdateChannel, getLocale: () => "en-US" },
        { appinfo },
        url,
      );
    const run = () => invoke("https://%NORA_UPDATE_HOST%update.xml");
    if (UpdateChannel === "daylight" && targets.includes(target)) {
      const result = await run();
      assert.equal(
        result,
        "https://updates.floorp.app/browser/daylight/" + target + "/update.xml",
      );
      console.log(result);
    } else {
      await assert.rejects(run, /Unexpected Daylight/);
    }
    assert.equal(await invoke("%PRODUCT%"), "A%2FB");
  }
}
