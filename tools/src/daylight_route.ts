// SPDX-License-Identifier: MPL-2.0

const host = "updates.floorp.app/browser/daylight/";
const marker = "REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER";
const slot =
  /case "NORA_UPDATE_HOST":\s*replacement = `\s*REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER\s*`\.trim\(\);\s*break;/;
const route = `case "NORA_UPDATE_HOST": {
          const { OS, XPCOMABI } = Services.appinfo;
          const target = OS + "/" + XPCOMABI.split("-")[0];
          if (this.UpdateChannel !== "daylight" || !["Linux/x86_64", "Linux/aarch64", "WINNT/x86_64", "Darwin/x86_64", "Darwin/aarch64"].includes(target)) {
            throw new Error("Unexpected Daylight update target");
          }
          return "${host}" + target + "/";
        }`;

export function bindDaylightRoute(source: string): string {
  if (
    source.split('case "NORA_UPDATE_HOST":').length !== 2 ||
    /browser\/(stable|beta|starlight)\/|qualification-daylight|releases\/download\/beta\//i
      .test(source)
  ) {
    throw new Error("Ambiguous Daylight update source");
  }
  const result = source.replace(slot, route);
  if (
    result.includes(marker) || !result.includes(route) ||
    result.split(host).length !== 2
  ) {
    throw new Error("Unexpected Daylight update slot");
  }
  return result;
}
