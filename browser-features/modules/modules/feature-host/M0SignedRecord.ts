// SPDX-License-Identifier: MPL-2.0

import { isHubIdentifier } from "./HubPageDescriptorValidation.ts";

export function createM0EmptySignedRecord(featureId: string): unknown {
  if (!isHubIdentifier(featureId)) throw new Error("invalid signed feature ID");
  return {
    schemaVersion: 2,
    featureId,
    desiredEnabled: false,
    selectedVersion: null,
    selectedDigest: null,
    selectedHealth: "unverified",
    selectedHealthBuild: null,
    rollbackVersion: null,
    rollbackDigest: null,
    rollbackHealthBuild: null,
    stateRevision: 0,
    pending: null,
    attempt: null,
    blockedReason: null,
    recentOutcomes: [],
    lastOutcome: null,
  };
}
