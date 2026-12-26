// SPDX-License-Identifier: MPL-2.0

export type M0ProviderBlockReason =
  | "cache-io"
  | "unsafe-layout"
  | "cache-contract"
  | "unsupported-crypto"
  | "unexpected";

export class M0ProviderInfrastructureFailure extends Error {
  constructor(readonly reason: M0ProviderBlockReason) {
    super("provider_blocked");
    this.name = "M0ProviderInfrastructureFailure";
  }
}
