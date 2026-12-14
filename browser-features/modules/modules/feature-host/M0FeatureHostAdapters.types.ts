// SPDX-License-Identifier: MPL-2.0

import type { PinnedFixture } from "./FeatureHostTypes.ts";

export interface M0IdentityCatalog {
  readonly featureId: string;
  hasVersion(version: string): boolean;
  digestForVersion(version: string): string | null;
  hasDigest(digest: string): boolean;
  compatibilityForVersion(
    version: string,
  ): PinnedFixture<string>["compatibility"] | null;
}

export interface M0PackageProvider {
  ensure(
    version: string,
    beforeDataRead?: () => void,
  ): Promise<PinnedFixture<string>>;
  load(
    digest: string,
    version: string,
    beforeDataRead?: () => void,
  ): Promise<PinnedFixture<string>>;
  // The verified source is immutable, but the previous owner may have
  // changed the data between preflight and its final cleanup.
  readonly checkCurrentData?: (version: string) => Promise<void>;
}

export interface M0PreparedRecordWrite {
  commit(beforeSubmit?: () => void): Promise<void>;
}

export interface M0RecordStoreAdapter {
  read(): Promise<unknown | null>;
  // Read-only check for a new install/update, never a replay or rollback.
  // prepare() remains authoritative for the actual durable transition.
  checkNewAdmission?(version: string): void;
  prepare(next: unknown, previous: unknown): M0PreparedRecordWrite;
}
