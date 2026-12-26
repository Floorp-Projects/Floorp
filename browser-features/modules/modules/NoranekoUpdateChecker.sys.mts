/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import {
  compareMachineVersions,
  parseMachineVersion,
  type UpdateType,
} from "../common/channel-machine-version.ts";
import { launchDevPorts } from "../common/dev-port-offset.ts";

export type { UpdateType } from "../common/channel-machine-version.ts";

const { NoranekoConstants } = ChromeUtils.importESModule(
  "resource://noraneko/modules/NoranekoConstants.sys.mjs",
);
const { UpdateUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/UpdateUtils.sys.mjs",
);

/** Launch-local dev port resolver. */
const launchDevPort = launchDevPorts();

const PREF_OLD_VERSION2 = "floorp.startup.oldVersion2";
// Legacy preference from older Floorp versions (pre-version2 system)
const PREF_OLD_VERSION_LEGACY = "floorp.startup.oldVersion";

export interface UpdateInfo {
  isFirstRun: boolean;
  isUpdated: boolean;
  updateType: UpdateType;
  oldVersion: string | null;
  newVersion: string;
}

export interface RemoteUpdateInfo {
  appVersion: string;
  appVersion2: string;
  buildID: string;
  buildID2: string;
  displayVersion: string;
  detailsURL: string;
  patchURL: string;
  patchSize: number;
  patchType: string;
  patchHashFunction: string;
  patchHashValue: string;
  updateType: string; // "major" or "minor" from XML
}

export interface Version2UpdateStatus {
  hasUpdate: boolean;
  updateType: UpdateType;
  localVersion2: string;
  localBuildID2: string;
  remoteVersion2: string | null;
  remoteBuildID2: string | null;
  detailsURL: string | null;
}

/**
 * Get the update.xml URL using nsIUpdateChecker.
 * This respects MOZ_UPDATE_URL and other Firefox update settings.
 */
function getUpdateXmlUrl(): string {
  // DEV ENVIRONMENT OVERRIDE
  const url = launchDevPort.httpOrigin("updateDevServer", "/update.xml");
  console.log(`[NoranekoUpdateChecker] Using DEV URL: ${url}`);
  return url;
}

/**
 * Fetch and parse update.xml from the server.
 */
export async function fetchRemoteUpdateInfo(): Promise<
  RemoteUpdateInfo | null
> {
  try {
    const url = await getUpdateXmlUrl();
    const response = await fetch(url);

    if (!response.ok) {
      console.error(
        `[NoranekoUpdateChecker] Failed to fetch update.xml: ${response.status}`,
      );
      return null;
    }

    const xmlText = await response.text();
    return parseUpdateXml(xmlText);
  } catch (error) {
    console.error("[NoranekoUpdateChecker] Error fetching update.xml:", error);
    return null;
  }
}

/**
 * Parse update.xml content to extract version info.
 */
function parseUpdateXml(xmlText: string): RemoteUpdateInfo | null {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");

    // Check for parser errors
    const parserError = doc.querySelector("parsererror");
    if (parserError) {
      console.error(
        "[NoranekoUpdateChecker] XML parsing error:",
        parserError.textContent,
      );
      return null;
    }

    const updateElement = doc.querySelector("update");
    if (!updateElement) {
      console.error("[NoranekoUpdateChecker] No <update> element found in XML");
      return null;
    }

    const patchElement = doc.querySelector("patch");

    return {
      appVersion: updateElement.getAttribute("appVersion") ?? "",
      appVersion2: updateElement.getAttribute("appVersion2") ?? "",
      buildID: updateElement.getAttribute("buildID") ?? "",
      buildID2: updateElement.getAttribute("buildID2") ?? "",
      displayVersion: updateElement.getAttribute("displayVersion") ?? "",
      detailsURL: updateElement.getAttribute("detailsURL") ?? "",
      patchURL: patchElement?.getAttribute("URL") ?? "",
      patchSize: parseInt(patchElement?.getAttribute("size") ?? "0", 10),
      patchType: patchElement?.getAttribute("type") ?? "complete",
      patchHashFunction: patchElement?.getAttribute("hashFunction") ?? "",
      patchHashValue: patchElement?.getAttribute("hashValue") ?? "",
      updateType: updateElement.getAttribute("type") ?? "major",
    };
  } catch (error) {
    console.error("[NoranekoUpdateChecker] Error parsing update.xml:", error);
    return null;
  }
}

/**
 * Check for version2-based updates by comparing local and remote versions.
 */
export async function checkForVersion2Updates(): Promise<Version2UpdateStatus> {
  const localVersion2 = NoranekoConstants.version2 as string;
  const localBuildID2 = NoranekoConstants.buildID2 as string;

  const remoteInfo = await fetchRemoteUpdateInfo();

  if (!remoteInfo) {
    return {
      hasUpdate: false,
      updateType: null,
      localVersion2,
      localBuildID2,
      remoteVersion2: null,
      remoteBuildID2: null,
      detailsURL: null,
    };
  }

  const remoteVersion2 = remoteInfo.appVersion2;
  const remoteBuildID2 = remoteInfo.buildID2;

  // Validate remote version - if empty, treat as no update available
  if (!remoteVersion2) {
    console.warn(
      "[NoranekoUpdateChecker] Remote appVersion2 is empty, skipping update check",
    );
    return {
      hasUpdate: false,
      updateType: null,
      localVersion2,
      localBuildID2,
      remoteVersion2: null,
      remoteBuildID2: null,
      detailsURL: null,
    };
  }

  const local = parseMachineVersion(localVersion2);
  const { comparison, updateType } = compareMachineVersions(
    local,
    parseMachineVersion(remoteVersion2),
  );
  const updateChannel = UpdateUtils.getUpdateChannel(false);
  const machineChannel = updateChannel === "daylight" ||
      updateChannel === "starlight"
    ? updateChannel
    : "stable";
  const hasVersionUpgrade = local?.channel === machineChannel &&
    comparison === 1;
  const isStableRebuild = (updateChannel === "release" ||
    updateChannel === "default") &&
    comparison === 0 &&
    local?.channel === "stable" &&
    !!remoteBuildID2 && localBuildID2 !== remoteBuildID2;

  return {
    hasUpdate: hasVersionUpgrade || isStableRebuild,
    updateType: hasVersionUpgrade ? updateType : null,
    localVersion2,
    localBuildID2,
    remoteVersion2,
    remoteBuildID2,
    detailsURL: remoteInfo.detailsURL,
  };
}

/**
 * Check for updates based on version2 (local pref comparison).
 * Returns information about the update state.
 *
 * Migration logic:
 * - If oldVersion2 exists: use it for comparison (normal case)
 * - If oldVersion2 is empty but legacy oldVersion exists: this is an existing user
 *   upgrading to the new version2 system - treat as updated, not first-run
 * - If both are empty: truly a first-run user
 */
export function checkIfUpdatedOnStartup(): UpdateInfo {
  const newVersion = NoranekoConstants.version2 as string;

  // Check for the new version2 preference
  const oldVersion2 = Services.prefs.getStringPref(PREF_OLD_VERSION2, "");

  // Check for legacy preference (old Floorp versions used this)
  const legacyOldVersion = Services.prefs.getStringPref(
    PREF_OLD_VERSION_LEGACY,
    "",
  );

  // Determine if this is truly a first run:
  // - If version2 pref exists, user has run this version before
  // - If legacy pref exists but version2 doesn't, this is an existing user upgrading
  // - If neither exists, this is a first-run user
  const hasVersion2Pref = oldVersion2 !== "";
  const hasLegacyPref = legacyOldVersion !== "";
  const isFirstRun = !hasVersion2Pref && !hasLegacyPref;

  if (isFirstRun) {
    return {
      isFirstRun: true,
      isUpdated: false,
      updateType: null,
      oldVersion: null,
      newVersion,
    };
  }

  // For existing users upgrading from legacy system:
  // - version2 pref is empty, but legacy pref exists
  // - Treat as an update from "unknown" to current version
  if (!hasVersion2Pref && hasLegacyPref) {
    console.log(
      `[NoranekoUpdateChecker] Migrating from legacy version system. Legacy version: ${legacyOldVersion}`,
    );
    return {
      isFirstRun: false,
      isUpdated: true,
      updateType: "minor", // Assume minor update for migration
      oldVersion: null, // We don't have comparable version2 from before
      newVersion,
    };
  }

  const { comparison, updateType } = compareMachineVersions(
    parseMachineVersion(oldVersion2),
    parseMachineVersion(newVersion),
  );

  return {
    isFirstRun: false,
    isUpdated: comparison === 1,
    updateType,
    oldVersion: oldVersion2,
    newVersion,
  };
}

/**
 * Save the current version2 to preferences.
 * Call this after initialization to record the current version.
 */
export function saveCurrentVersion(): void {
  const currentVersion = NoranekoConstants.version2 as string;
  Services.prefs.setStringPref(PREF_OLD_VERSION2, currentVersion);
}

/**
 * Check for version2 updates and trigger Firefox update if needed.
 * This will invoke the native Firefox update mechanism.
 */
export async function triggerUpdateIfNeeded(): Promise<{
  triggered: boolean;
  status: Version2UpdateStatus;
}> {
  const status = await checkForVersion2Updates();

  if (!status.hasUpdate) {
    console.log("[NoranekoUpdateChecker] No version2 update available");
    return { triggered: false, status };
  }

  console.log(
    `[NoranekoUpdateChecker] Version2 update detected: ${status.localVersion2} -> ${status.remoteVersion2}`,
  );

  // IMPLEMENTATION DELETED AS REQUESTED
  console.log(
    "[NoranekoUpdateChecker] Update execution logic has been removed.",
  );

  return { triggered: false, status };
}
