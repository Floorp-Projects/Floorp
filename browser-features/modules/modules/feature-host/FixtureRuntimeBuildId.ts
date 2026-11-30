// SPDX-License-Identifier: MPL-2.0

type RuntimeServices = {
  Services?: {
    appinfo?: {
      appBuildID?: unknown;
    };
  };
};

export function currentFixtureRuntimeBuildIds(): readonly string[] {
  const buildId = (globalThis as RuntimeServices).Services?.appinfo
    ?.appBuildID;
  if (typeof buildId !== "string" || buildId.length === 0) {
    throw new Error(
      "fixture runtime BuildID is unavailable outside the browser",
    );
  }
  return Object.freeze([buildId]);
}
