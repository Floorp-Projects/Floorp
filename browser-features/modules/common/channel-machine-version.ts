// SPDX-License-Identifier: MPL-2.0

export type UpdateType = "major" | "minor" | "patch" | null;

const BASE_COMPONENTS = ["major", "minor", "patch"] as const;
export const STARLIGHT_EPOCH = "0.1.0";
const MACHINE_VERSION =
  /^([0-9]+)\.([0-9]+)(?:\.([0-9]+))?(?:-(daylight|starlight)\.([1-9][0-9]*))?$/;

type BaseVersion = readonly [string, string, string];
type ChannelMachineVersion =
  | { channel: "stable"; base: BaseVersion; sequence: null }
  | { channel: "daylight" | "starlight"; base: BaseVersion; sequence: string };

interface MachineVersionComparison {
  comparison: -1 | 0 | 1 | null;
  updateType: UpdateType;
}

export function parseMachineVersion(
  value: string,
): ChannelMachineVersion | null {
  const match = MACHINE_VERSION.exec(value);
  if (!match || match[0] !== value) return null;
  const [, major, minor, patch, channel, sequence] = match;
  if (!sequence) {
    // Stable already accepted two numeric components with an implicit patch.
    return {
      channel: "stable",
      base: [
        major.replace(/^0+(?=[0-9])/, ""),
        minor.replace(/^0+(?=[0-9])/, ""),
        (patch ?? "0").replace(/^0+(?=[0-9])/, ""),
      ],
      sequence: null,
    };
  }

  if (!patch) return null;
  const base = [major, minor, patch] as const;
  if (base.some((part) => part.length > 1 && part.startsWith("0"))) {
    return null;
  }
  if (channel === "daylight") return { channel, base, sequence };
  return base.join(".") === STARLIGHT_EPOCH
    ? { channel: "starlight", base, sequence }
    : null;
}

function compareDecimal(local: string, remote: string): -1 | 0 | 1 {
  if (remote.length !== local.length) {
    return remote.length > local.length ? 1 : -1;
  }
  if (remote === local) return 0;
  return remote > local ? 1 : -1;
}

/** Compare a candidate against an installed version within a single channel. */
export function compareMachineVersions(
  local: ChannelMachineVersion | null,
  remote: ChannelMachineVersion | null,
): MachineVersionComparison {
  if (!local || !remote || local.channel !== remote.channel) {
    return { comparison: null, updateType: null };
  }

  const changedComponent = BASE_COMPONENTS.findIndex(
    (_, index) => local.base[index] !== remote.base[index],
  );
  const baseUpdateType = BASE_COMPONENTS[changedComponent] ?? null;
  if (baseUpdateType) {
    const comparison = compareDecimal(
      local.base[changedComponent],
      remote.base[changedComponent],
    );
    return { comparison, updateType: comparison === 1 ? baseUpdateType : null };
  }

  if (local.sequence !== null && remote.sequence !== null) {
    const comparison = compareDecimal(local.sequence, remote.sequence);
    return { comparison, updateType: comparison === 1 ? "patch" : null };
  }

  return { comparison: 0, updateType: null };
}
