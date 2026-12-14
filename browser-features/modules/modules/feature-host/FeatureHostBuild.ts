// SPDX-License-Identifier: MPL-2.0

// The same contract is used by pinned admission, signed policy binding and
// the local Core preview. Keep this module independent of host startup,
// package definitions, the journal and the profile.
export const HOST_SCHEMA = 2;
export const HOST_BUILD_ID = "m0-schema-2";

export function localBuildIdentity(version: unknown, core: unknown) {
  return {
    version: typeof version === "string" && version.length <= 19 &&
        /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(version)
      ? version
      : null,
    core: typeof core === "string" && core.length === 36 &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(core)
      ? core
      : null,
  };
}
