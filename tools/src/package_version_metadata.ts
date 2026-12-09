// SPDX-License-Identifier: MPL-2.0

import {
  parseMachineVersion,
  STARLIGHT_EPOCH,
} from "../../browser-features/modules/common/channel-machine-version.ts";

export interface PackageVersionMetadata {
  schemaVersion: 1;
  flavor: "stable" | "daylight" | "starlight";
  machineVersion: string;
  geckoVersion: string;
  displayVersion: string;
  buildDate: string;
  snapshotSequence: string | null;
  revision: number | null;
  windowsProductVersion: [number, number, number, number];
}

const GECKO_VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?(b[1-9][0-9]*)?$/;
const WINDOWS_VERSION_MAX = 65535;

export function readMetadataObject(
  value: unknown,
  path: string,
  fields: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must be a JSON object`);
  }
  const field = Object.keys(value).find((key) => !fields.includes(key));
  if (field !== undefined) {
    throw new Error(`${path} has unknown field ${field}`);
  }
  return value as Record<string, unknown>;
}

function windowsProductVersion(
  major: string,
  minor: string,
  patch: string,
  fourth: string,
): PackageVersionMetadata["windowsProductVersion"] {
  const fields = [major, minor, patch, fourth];
  if (
    fields.some((field) =>
      field.length > 5 || Number(field) > WINDOWS_VERSION_MAX
    )
  ) {
    throw new Error(
      `Windows product version ${fields.join(".")} exceeds a 16-bit component`,
    );
  }
  return [Number(major), Number(minor), Number(patch), Number(fourth)];
}

export function derivePackageVersionMetadata(
  packageVersion: unknown,
  input: unknown,
): PackageVersionMetadata {
  const stable = typeof packageVersion === "string"
    ? parseMachineVersion(packageVersion)
    : null;
  if (
    stable?.channel !== "stable" || stable.base.join(".") !== packageVersion
  ) {
    throw new Error(
      "package.json version must be a canonical numeric Stable version",
    );
  }

  const {
    schemaVersion,
    flavor,
    geckoVersion,
    buildDate,
    snapshotSequence,
    revision,
  } = readMetadataObject(input, "package version input", [
    "schemaVersion",
    "flavor",
    "geckoVersion",
    "buildDate",
    "snapshotSequence",
    "revision",
  ]);
  if (schemaVersion !== 1) throw new Error("schemaVersion must be 1");
  if (flavor !== "stable" && flavor !== "daylight" && flavor !== "starlight") {
    throw new Error("flavor must be stable, daylight, or starlight");
  }
  const gecko = typeof geckoVersion === "string"
    ? GECKO_VERSION.exec(geckoVersion)
    : null;
  if (
    !gecko || gecko[0] !== geckoVersion || (flavor === "stable" && gecko[4])
  ) {
    throw new Error(
      "geckoVersion must match the flavor's Gecko version format",
    );
  }
  const geckoProductVersion = windowsProductVersion(
    gecko[1],
    gecko[2],
    gecko[3] ?? "0",
    "0",
  );
  if (typeof buildDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(buildDate)) {
    throw new Error("buildDate must be a UTC calendar date (YYYY-MM-DD)");
  }
  const date = new Date(buildDate);
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== buildDate
  ) {
    throw new Error("buildDate must be a valid UTC calendar date");
  }

  if (flavor === "stable") {
    if (snapshotSequence !== undefined || revision !== undefined) {
      throw new Error(
        "Stable metadata cannot include snapshotSequence or revision",
      );
    }
    return {
      schemaVersion,
      flavor,
      machineVersion: packageVersion,
      geckoVersion,
      displayVersion: `${packageVersion}@${geckoVersion}`,
      buildDate,
      snapshotSequence: null,
      revision: null,
      windowsProductVersion: geckoProductVersion,
    };
  }

  const base = flavor === "starlight" ? STARLIGHT_EPOCH : packageVersion;
  if (typeof snapshotSequence !== "string") {
    throw new Error(
      "snapshotSequence must be a canonical positive decimal string",
    );
  }
  const machineVersion = `${base}-${flavor}.${snapshotSequence}`;
  const version = parseMachineVersion(machineVersion);
  if (version?.channel !== flavor) {
    throw new Error(
      "snapshotSequence must be a canonical positive decimal string",
    );
  }
  const snapshotRevision = revision === undefined ? 1 : revision;
  if (
    typeof snapshotRevision !== "number" ||
    !Number.isSafeInteger(snapshotRevision) ||
    snapshotRevision < 1
  ) {
    throw new Error("revision must be a positive safe integer");
  }

  const product = flavor === "daylight" ? "Daylight" : "Starlight";
  const revisionSuffix = snapshotRevision === 1
    ? ""
    : ` (revision ${snapshotRevision})`;
  return {
    schemaVersion,
    flavor,
    machineVersion,
    geckoVersion,
    displayVersion: `Floorp ${product} Snapshot ${buildDate}${revisionSuffix}`,
    buildDate,
    snapshotSequence,
    revision: snapshotRevision,
    windowsProductVersion: windowsProductVersion(
      ...version.base,
      snapshotSequence,
    ),
  };
}
