// SPDX-License-Identifier: MPL-2.0

import type { FindbarPlacement } from "../FindbarPlacement.sys.mts";

export type PlacementValue = boolean | FindbarPlacement | null;

export type PlacementRead =
  | { status: "missing" }
  | {
    status: "present";
    revision: string;
    schemaVersion: number;
    value: PlacementValue;
  }
  | {
    status: "error";
    code: "CORRUPT_DATA" | "INCOMPATIBLE_SCHEMA";
    schemaVersion?: number;
  };
