// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert as harnessAssert,
  assertEquals as harnessAssertEquals,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";
import {
  FEATURE_PACKAGE_MAX_BYTES,
  signFeaturePackage,
} from "../package/FeaturePackageVerifier.ts";
import { waitForCommand } from "../../RecoveryDeadline.ts";
import type {
  Hooks,
  Host,
  SignedJournalForTests,
  SignedPackageAuthorization,
  SignedPackageFixture,
  SignedPackageOptions,
  SigningAuthority,
} from "./M3cSignedExecutionAcceptance.types.ts";

export const signedModule = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/M3cSignedExecution.sys.mjs",
) as typeof import("../M3cSignedExecution.sys.mts");
export const hostModule = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
) as typeof import("../FeatureHost.sys.mts");
export const encoder = new TextEncoder();
export const source =
  '(() => { let activations = 0; globalThis.__floorpM0 = { activate() { activations += 1; }, attachWindow() {}, health() { return "m3c:" + activations; }, deactivate() {} }; })();';

export function assert(condition: unknown, message: string): asserts condition {
  harnessAssert(condition, message);
}

export function assertEquals<T>(actual: T, expected: T, message: string): void {
  harnessAssertEquals(actual, expected, message);
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

export async function createSigningAuthority(): Promise<SigningAuthority> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const publicKey = btoa(String.fromCharCode(
    ...new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
  )).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return { keyPair, keyId: "ephemeral-m3c-key", publicKey };
}

export function authorizationFor(
  authority: SigningAuthority,
  featureId: string,
  minimumReleaseSequence = 1,
): SignedPackageAuthorization {
  return {
    trustKind: "core-system-principal",
    policy: {
      featureId,
      hostSchema: 2,
      hostBuildId: "caller-value-is-ignored",
      runtimeBuildId: "caller-value-is-ignored",
      allowedCapabilities: [],
      minimumReleaseSequence,
      trustedKeys: [{
        keyId: authority.keyId,
        publicKey: authority.publicKey,
      }],
    },
  };
}

export async function signedPackage(
  options: SignedPackageOptions = {},
): Promise<SignedPackageFixture> {
  const authority = options.authority ?? await createSigningAuthority();
  const sourceText = options.source ?? source;
  const sourceBytes = encoder.encode(sourceText);
  const featureId = options.featureId ?? "m3c-signed-test";
  const version = options.version ?? "same-display-label";
  const releaseSequence = options.releaseSequence ?? 1;
  const compatibility = {
    hostSchema: 2,
    hostBuildId: "m0-schema-2",
    runtimeBuildIds: [Services.appinfo.appBuildID],
    capabilities: [],
  };
  const manifest = {
    featureId,
    version,
    releaseSequence,
    sourceBytes: sourceBytes.length,
    sourceSha256: hex(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", arrayBuffer(sourceBytes)),
      ),
    ),
    compatibility,
  };
  const signingBytes = encoder.encode(
    "floorp-feature-package:v1\n" +
      JSON.stringify({ formatVersion: 1, keyId: authority.keyId, manifest }),
  );
  const signature = btoa(String.fromCharCode(
    ...new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        authority.keyPair.privateKey,
        arrayBuffer(signingBytes),
      ),
    ),
  )).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const bytes = encoder.encode(JSON.stringify({
    formatVersion: 1,
    keyId: authority.keyId,
    manifest,
    source: sourceText,
    signature,
  }));
  return {
    bytes,
    authorization: authorizationFor(
      authority,
      featureId,
      options.minimumReleaseSequence,
    ),
  };
}

export function testId(): string {
  return Services.uuid.generateUUID().toString().slice(1, -1).toLowerCase();
}

export function ownedRoot(name: string, id: string): nsIFile {
  const root = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile);
  root.append(name);
  if (name === "floorp-signed-package-cache-v1") root.append("tests");
  root.append(id);
  return root;
}

export function featureRoot(
  name: string,
  id: string,
  featureId: string,
): nsIFile {
  const root = ownedRoot(name, id);
  root.append(featureId);
  return root;
}

export function journalFile(id: string, featureId: string): nsIFile {
  const file = featureRoot(
    "floorp-hotfix-signed-tests-v1",
    id,
    featureId,
  );
  file.append("state.json");
  return file;
}

export async function readJournal(
  id: string,
  featureId: string,
): Promise<SignedJournalForTests> {
  const value: unknown = await IOUtils.readJSON(
    journalFile(id, featureId).path,
  );
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "journal is not an object",
  );
  return value as SignedJournalForTests;
}

export async function assertFacadeRejects(
  promise: Promise<unknown>,
  code: string,
): Promise<InstanceType<typeof signedModule.M3cSignedFacadeError>> {
  try {
    await promise;
  } catch (error) {
    assert(
      error instanceof signedModule.M3cSignedFacadeError,
      "expected a signed facade error",
    );
    assertEquals(error.code, code, "facade error category");
    return error;
  }
  throw new Error("expected facade rejection");
}

export async function removeTestRoots(id: string): Promise<void> {
  await IOUtils.remove(
    ownedRoot("floorp-hotfix-signed-tests-v1", id).path,
    { recursive: true, ignoreAbsent: true },
  );
  await IOUtils.remove(
    ownedRoot("floorp-signed-package-cache-v1", id).path,
    { recursive: true, ignoreAbsent: true },
  );
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

async function testSignedStageInstallEnableAndReopen(): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let host: Host | null = null;
  let reopened: Host | null = null;
  let clean = false;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    const staged = await host.stage(fixture.bytes);
    assertEquals(staged.version, "same-display-label", "display label");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations,
      "stage evaluates no source",
    );
    const stagedJournal = await readJournal(id, featureId);
    assertEquals(stagedJournal.lifecycle.stateRevision, 0, "stage revision");
    assertEquals(stagedJournal.highWater, null, "stage high-water");
    assertEquals(stagedJournal.packages.length, 0, "stage journal metadata");
    const installed = await host.install(
      "m3c-install",
      0,
      staged.packageSha256,
    );
    assertEquals(installed.status, "succeeded", "disabled install");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations,
      "disabled install evaluates no source",
    );
    const installedDiagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(installedDiagnostics.revision, 2, "install journal revision");
    const installedJournal = await readJournal(id, featureId);
    assertEquals(
      installedJournal.lifecycle.stateRevision,
      2,
      "install journal boundary",
    );
    assertEquals(
      installedJournal.highWater?.releaseSequence,
      1,
      "install release floor",
    );
    assertEquals(
      installedJournal.highWater?.packageSha256,
      staged.packageSha256,
      "install release identity",
    );
    const enabled = await host.enable(
      "m3c-enable",
      installedDiagnostics.revision,
    );
    assertEquals(enabled.status, "succeeded", "enable");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations + 1,
      "enable evaluates source once",
    );
    const diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(
      diagnostics.selectedPackageSha256,
      staged.packageSha256,
      "package hash is lifecycle identity",
    );
    const closePromise = host.close();
    assert(host.close() === closePromise, "close promise is shared");
    await closePromise;
    host = null;

    const reopenedHost = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    reopened = reopenedHost;
    const reopenedDiagnostics = reopenedHost.diagnostics() as {
      selectedPackageSha256: string | null;
    };
    assertEquals(
      reopenedDiagnostics.selectedPackageSha256,
      staged.packageSha256,
      "close/reopen retains package identity",
    );
    await reopenedHost.close();
    reopened = null;
    clean = true;
  } finally {
    if (host) await host.close();
    if (reopened) await reopened.close();
    if (clean) {
      await IOUtils.remove(
        ownedRoot("floorp-hotfix-signed-tests-v1", id).path,
        { recursive: true, ignoreAbsent: true },
      );
      await IOUtils.remove(
        ownedRoot("floorp-signed-package-cache-v1", id).path,
        { recursive: true, ignoreAbsent: true },
      );
    }
  }
}

async function testStageMustBeRestagedAfterReopen(): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  let host:
    | Awaited<
      ReturnType<typeof signedModule.createSignedFeatureHostForTests>
    >
    | null = null;
  let reopened:
    | Awaited<
      ReturnType<typeof signedModule.createSignedFeatureHostForTests>
    >
    | null = null;
  let clean = false;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    const staged = await host.stage(fixture.bytes);
    await host.close();
    host = null;

    reopened = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    assertEquals(
      reopened.metadata().length,
      0,
      "stage metadata is not journaled",
    );
    const restaged = await reopened.stage(fixture.bytes);
    assertEquals(
      restaged.packageSha256,
      staged.packageSha256,
      "restage returns the same package identity",
    );
    await reopened.close();
    reopened = null;
    clean = true;
  } finally {
    if (host) await host.close();
    if (reopened) await reopened.close();
    if (clean) {
      await IOUtils.remove(
        ownedRoot("floorp-hotfix-signed-tests-v1", id).path,
        { recursive: true, ignoreAbsent: true },
      );
      await IOUtils.remove(
        ownedRoot("floorp-signed-package-cache-v1", id).path,
        { recursive: true, ignoreAbsent: true },
      );
    }
  }
}

async function testReopenReclaimsOnlyUnreferencedPackages(): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const authority = await createSigningAuthority();
  const authorization = authorizationFor(authority, featureId);
  const hooks = { excludeWindowsForTests: true };
  const makePackage = (releaseSequence: number) =>
    signedPackage({ authority, releaseSequence });
  const revision = async () => {
    const value = (await readJournal(id, featureId)).lifecycle.stateRevision;
    assert(typeof value === "number", "journal has a numeric revision");
    return value;
  };
  let host: Host | null = null;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    const v1 = await host.stage((await makePackage(1)).bytes);
    assertEquals(
      (await host.install("cache-install", 0, v1.packageSha256)).status,
      "succeeded",
      "install v1",
    );
    assertEquals(
      (await host.enable("cache-enable", await revision())).status,
      "succeeded",
      "enable v1",
    );
    const v2 = await host.stage((await makePackage(2)).bytes);
    assertEquals(
      (await host.update(
        "cache-update",
        await revision(),
        v2.packageSha256,
      )).status,
      "succeeded",
      "update to v2",
    );
    for (let sequence = 3; sequence <= 32; sequence++) {
      await host.stage((await makePackage(sequence)).bytes);
    }
    await host.close();
    host = null;

    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    assertEquals(host.metadata().length, 2, "only admitted metadata survives");
    const beforeStage = hostModule.m0PayloadEvaluationsForTests();
    const next = await host.stage((await makePackage(33)).bytes);
    assertEquals(next.releaseSequence, 33, "stage through a full cache");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      beforeStage,
      "reclamation and staging evaluate no source",
    );
    const cacheRoot = featureRoot(
      "floorp-signed-package-cache-v1",
      id,
      featureId,
    );
    const paths = await IOUtils.getChildren(cacheRoot.path);
    assertEquals(paths.length, 32, "cache stays at its package limit");
    for (const entry of [v1, v2, next]) {
      const file = cacheRoot.clone();
      file.append(entry.packageSha256);
      assert(file.exists(), "selected, rollback and staged packages are kept");
    }
    assertEquals(
      (await host.rollback("cache-rollback", await revision())).status,
      "succeeded",
      "verified rollback still works after reclamation",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      v1.packageSha256,
      "rollback activates v1",
    );
  } finally {
    if (host) await host.close();
    await removeTestRoots(id);
  }
}

async function testFullInactiveCatalog(missing: boolean): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const authority = await createSigningAuthority();
  const authorization = authorizationFor(authority, featureId);
  const hooks = { excludeWindowsForTests: true };
  const evaluations = hostModule.m0PayloadEvaluationsForTests();
  const make = async (releaseSequence: number) =>
    (await signedPackage({ authority, releaseSequence })).bytes;
  let host: Host | null = null;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    const first = await host.stage(await make(1));
    const installed = await host.install("inactive-1", 0, first.packageSha256);
    assertEquals(installed.status, "succeeded", "inactive install");
    const current = await make(32);
    let selected = first;
    for (let release = 2; release <= 32; release++) {
      const revision = host.diagnostics().revision;
      assert(typeof revision === "number", "revision available");
      selected = await host.stage(
        release === 32 ? current : await make(release),
      );
      const updated = await host.update(
        "inactive-" + release,
        revision,
        selected.packageSha256,
      );
      assertEquals(updated.status, "succeeded", "inactive update " + release);
    }
    const full = await readJournal(id, featureId);
    assertEquals(
      full.highWater?.releaseSequence,
      32,
      "floor follows selection",
    );
    assertEquals(full.packages.length, 32, "every package is still referenced");
    // A missing envelope frees disk space, not an identity. Refusing a
    // new version must not leave its unrelated bytes in the cache.
    const cache = featureRoot("floorp-signed-package-cache-v1", id, featureId);
    if (missing) {
      await IOUtils.remove(PathUtils.join(cache.path, first.packageSha256));
    }
    const entries = async () =>
      (await IOUtils.getChildren(cache.path)).sort().join();
    const before = await entries();
    const next = await make(33);
    for (const reopen of [false, true]) {
      if (reopen) {
        await host.close();
        host = await signedModule.reopenSignedFeatureHostForTests(
          id,
          featureId,
          true,
          authorization,
          hooks,
        );
      }
      assertEquals(host.metadata().length, 32, "no free identity");
      await assertFacadeRejects(
        host.stage(Uint8Array.of(1)),
        "package-unavailable",
      );
      await assertFacadeRejects(host.stage(next), "catalog-full");
      assertEquals(await entries(), before, "refusal leaves the cache intact");
      assertEquals(
        (await host.stage(current)).packageSha256,
        selected.packageSha256,
        "same package still stages without a new slot",
      );
      const replay = await host.install("inactive-1", 0, first.packageSha256);
      assertEquals(
        JSON.stringify(replay),
        JSON.stringify(installed),
        "old receipt replays",
      );
      const state = host.diagnostics();
      assertEquals(state.desiredEnabled, false, "update does not enable");
      assertEquals(state.blocked, false, "capacity is not a provider outage");
      assertEquals(
        state.selectedPackageSha256,
        selected.packageSha256,
        "selection retained",
      );
      assertEquals(
        JSON.stringify(await readJournal(id, featureId)),
        JSON.stringify(full),
        "no admission or receipt changed",
      );
      assertEquals(
        hostModule.m0PayloadEvaluationsForTests(),
        evaluations,
        "no source evaluation from pressure or replay",
      );
    }

    // Explicit, independently requested selections exercise both sides of
    // receipt expiry. A failed stage must never perform them on its own.
    for (const txId of ["select-a", "select-b"]) {
      const revision = host.diagnostics().revision;
      assert(typeof revision === "number", "selection revision");
      const result = await host.update(txId, revision, selected.packageSha256);
      assertEquals(result.status, "succeeded", "select the admitted package");
      assertEquals(
        JSON.stringify(host.queryOutcome("inactive-1")),
        JSON.stringify(
          txId === "select-a" ? installed : "outcome_unknown_or_expired",
        ),
        "only the normal receipt horizon expires the oldest outcome",
      );
    }
    await assertFacadeRejects(
      host.install("inactive-1", 0, first.packageSha256),
      "stale_revision",
    );
    const second = host.queryOutcome("inactive-2");
    assert(second !== "outcome_unknown_or_expired", "second receipt retained");
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    assertEquals(
      host.metadata().length,
      31,
      "one identity no longer referenced",
    );
    const revision = host.diagnostics().revision;
    assert(typeof revision === "number", "reopened revision");
    await assertFacadeRejects(
      host.install("inactive-1", 0, first.packageSha256),
      "invalid transaction descriptor",
    );
    assertEquals(
      host.queryOutcome("inactive-1"),
      "outcome_unknown_or_expired",
      "an expired request is not repeated",
    );
    assert(
      second.request.target && second.request.expectedRevision !== null,
      "original request",
    );
    const replay = await host.update(
      "inactive-2",
      second.request.expectedRevision,
      second.request.target,
    );
    assertEquals(
      JSON.stringify(replay),
      JSON.stringify(second),
      "oldest retained update replays",
    );
    const admitted = await host.stage(next);
    const result = await host.update(
      "inactive-33",
      revision,
      admitted.packageSha256,
    );
    assertEquals(result.status, "succeeded", "update after receipt expiry");
    assertEquals(
      host.queryOutcome("inactive-2"),
      "outcome_unknown_or_expired",
      "next natural expiry",
    );
    const final = await readJournal(id, featureId);
    assertEquals(final.highWater?.releaseSequence, 33, "new sequence floor");
    assertEquals(
      final.highWater?.packageSha256,
      admitted.packageSha256,
      "floor identity",
    );
    assertEquals(host.diagnostics().desiredEnabled, false, "remains disabled");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations,
      "inactive throughout",
    );
    assertEquals(
      (await IOUtils.getChildren(cache.path)).length,
      32,
      "cache bound",
    );
  } finally {
    if (host) await host.close();
    await removeTestRoots(id);
  }
}

async function testOnlyReferencedPackagesSurviveWrite(
  operation: "disable" | "update",
): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const authority = await createSigningAuthority();
  const authorization = authorizationFor(authority, featureId);
  const hooks = { excludeWindowsForTests: true };
  const stage = async (owner: Host, releaseSequence: number) =>
    owner.stage((await signedPackage({ authority, releaseSequence })).bytes);
  const revision = (owner: Host) => {
    const { revision } = owner.diagnostics();
    assert(typeof revision === "number", "numeric owner revision");
    return revision;
  };
  const hashes = (entries: SignedJournalForTests["packages"]) =>
    entries.map((entry) => entry.packageSha256).sort().join();
  let host: Host | null = null;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    const v1 = await stage(host, 1);
    const install = await host.install("install", 0, v1.packageSha256);
    assertEquals(install.status, "succeeded", "install the first envelope");
    assertEquals(
      (await host.enable("enable", revision(host))).status,
      "succeeded",
      "verify v1",
    );
    const admitted = [v1];
    for (const sequence of [2, 3]) {
      const entry = await stage(host, sequence);
      const updated = await host.update(
        "update-" + sequence,
        revision(host),
        entry.packageSha256,
      );
      assertEquals(updated.status, "succeeded", "replace the active package");
      admitted.push(entry);
    }
    // v1 now survives only through past receipts. Fill the remaining slots
    // before the next write, unlike the close-immediately control above.
    const v4 = await stage(host, 4);
    for (let sequence = 5; sequence <= 32; sequence++) {
      await stage(host, sequence);
    }
    const enabled = operation === "update";
    const write = enabled
      ? await host.update("update-4", revision(host), v4.packageSha256)
      : await host.disable("disable", revision(host));
    assertEquals(write.status, "succeeded", "commit with a full catalog");
    if (enabled) admitted.push(v4);
    assertEquals(
      host.metadata().length,
      32,
      "live staging tokens remain valid",
    );
    const saved = await readJournal(id, featureId);
    await host.close();
    host = null;

    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    const selected = admitted[admitted.length - 1];
    const rollback = admitted[admitted.length - 2];
    const restored = host.metadata();
    const before = revision(host);
    const evaluations = hostModule.m0PayloadEvaluationsForTests();
    const next = await stage(host, 33);
    assertEquals(next.releaseSequence, 33, "reclaim an unreferenced slot");
    assertEquals(
      hashes(saved.packages),
      hashes(admitted),
      "only referenced metadata was written",
    );
    assertEquals(
      hashes(restored),
      hashes(admitted),
      "no unrelated staged token restored",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      selected.packageSha256,
      "staging preserves the selection",
    );
    assertEquals(
      host.diagnostics().desiredEnabled,
      enabled,
      "reopen preserves explicit intent",
    );
    const cache = featureRoot("floorp-signed-package-cache-v1", id, featureId);
    const files = await IOUtils.getChildren(cache.path);
    assertEquals(
      files.length,
      32,
      "reclamation keeps the original cache bound",
    );
    for (const entry of [...admitted, next]) {
      assert(
        files.includes(PathUtils.join(cache.path, entry.packageSha256)),
        "referenced envelope retained",
      );
    }
    const replay = await host.install("install", 0, v1.packageSha256);
    assertEquals(
      JSON.stringify(replay),
      JSON.stringify(install),
      "exact historical receipt still replays",
    );
    assertEquals(
      revision(host),
      before,
      "staging and replay never commit a transaction",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations,
      "no staging or replay evaluation",
    );

    const result = await host.rollback("rollback", before);
    assertEquals(
      result.status,
      "succeeded",
      "rollback after cache reclamation",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      rollback.packageSha256,
      "previous verified selection restored",
    );
    assertEquals(
      host.diagnostics().desiredEnabled,
      enabled,
      "disabled rollback remains disabled",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations + Number(enabled),
      "only a live rollback evaluates its target",
    );
    const final = await readJournal(id, featureId);
    assertEquals(
      hashes(final.packages),
      hashes(admitted),
      "rollback does not adopt the next staged package",
    );
    assertEquals(
      final.highWater?.releaseSequence,
      selected.releaseSequence,
      "rollback preserves sequence floor",
    );
    assertEquals(
      final.highWater?.packageSha256,
      selected.packageSha256,
      "rollback preserves floor identity",
    );
  } finally {
    if (host) await host.close();
    await removeTestRoots(id);
  }
}

async function testSequenceFloorRollbackReplayAndFailedRestoration(): Promise<
  void
> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const authority = await createSigningAuthority();
  const firstPackage = await signedPackage({
    authority,
    featureId,
    releaseSequence: 1,
  });
  const secondPackage = await signedPackage({
    authority,
    featureId,
    releaseSequence: 2,
  });
  const lowerPackage = await signedPackage({
    authority,
    featureId,
    releaseSequence: 1,
    version: "lower-envelope",
  });
  const equivocalPackage = await signedPackage({
    authority,
    featureId,
    releaseSequence: 2,
    version: "equivocal-envelope",
  });
  const failedPackage = await signedPackage({
    authority,
    featureId,
    releaseSequence: 3,
    source: 'throw new Error("m3c candidate failure");',
  });
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let host: Host | null = null;
  let clean = false;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      firstPackage.authorization,
      { excludeWindowsForTests: true },
    );
    const first = await host.stage(firstPackage.bytes);
    const installed = await host.install(
      "m3c-sequence-one-install",
      0,
      first.packageSha256,
    );
    assertEquals(installed.status, "succeeded", "sequence one install");
    let diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(diagnostics.revision, 2, "sequence one install revision");
    let journal = await readJournal(id, featureId);
    assertEquals(journal.highWater?.releaseSequence, 1, "sequence one floor");
    assertEquals(
      journal.highWater?.packageSha256,
      first.packageSha256,
      "sequence one identity",
    );

    const enabled = await host.enable(
      "m3c-sequence-one-enable",
      diagnostics.revision,
    );
    assertEquals(enabled.status, "succeeded", "sequence one enable");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations + 1,
      "sequence one evaluated once",
    );

    const second = await host.stage(secondPackage.bytes);
    const replayedStage = await host.stage(secondPackage.bytes);
    assertEquals(
      second.packageSha256,
      replayedStage.packageSha256,
      "same envelope retains identity",
    );
    assertEquals(
      first.version,
      second.version,
      "same source label is permitted",
    );
    assert(
      first.packageSha256 !== second.packageSha256,
      "different envelopes must have distinct identities",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations + 1,
      "staging and exact replay do not evaluate source",
    );

    diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    const updateRevision = diagnostics.revision;
    const update = await host.update(
      "m3c-sequence-two-update",
      updateRevision,
      second.packageSha256,
    );
    assertEquals(update.status, "succeeded", "sequence two update");
    diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    journal = await readJournal(id, featureId);
    assertEquals(journal.highWater?.releaseSequence, 2, "sequence two floor");
    assertEquals(
      journal.highWater?.packageSha256,
      second.packageSha256,
      "sequence two identity",
    );
    const evaluationsAfterUpdate = hostModule.m0PayloadEvaluationsForTests();
    assertEquals(
      evaluationsAfterUpdate,
      baselineEvaluations + 2,
      "sequence two update evaluates once",
    );

    const replay = await host.update(
      "m3c-sequence-two-update",
      updateRevision,
      second.packageSha256,
    );
    assertEquals(replay.status, update.status, "transaction replay result");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluationsAfterUpdate,
      "transaction replay does not evaluate source",
    );
    assertEquals(
      (await readJournal(id, featureId)).lifecycle.stateRevision,
      diagnostics.revision,
      "transaction replay does not write the journal",
    );

    const rollback = await host.rollback(
      "m3c-sequence-one-rollback",
      diagnostics.revision,
    );
    assertEquals(rollback.status, "succeeded", "exact sequence one rollback");
    diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(
      diagnostics.selectedPackageSha256,
      first.packageSha256,
      "rollback restores sequence one identity",
    );
    journal = await readJournal(id, featureId);
    assertEquals(journal.highWater?.releaseSequence, 2, "rollback keeps floor");
    assertEquals(
      journal.highWater?.packageSha256,
      second.packageSha256,
      "rollback keeps sequence two identity at floor",
    );

    const revisionBeforeRejectedAdmissions = diagnostics.revision;
    const evaluationsBeforeRejectedAdmissions = hostModule
      .m0PayloadEvaluationsForTests();
    const lower = await host.stage(lowerPackage.bytes);
    await assertFacadeRejects(
      host.update(
        "m3c-new-lower-admission",
        revisionBeforeRejectedAdmissions,
        lower.packageSha256,
      ),
      "sequence-too-low",
    );
    const equivocal = await host.stage(equivocalPackage.bytes);
    await assertFacadeRejects(
      host.update(
        "m3c-same-sequence-equivocation",
        revisionBeforeRejectedAdmissions,
        equivocal.packageSha256,
      ),
      "sequence-equivocation",
    );
    diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(
      diagnostics.revision,
      revisionBeforeRejectedAdmissions,
      "rejected admissions do not advance revision",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluationsBeforeRejectedAdmissions,
      "rejected admissions do not evaluate source",
    );
    journal = await readJournal(id, featureId);
    assertEquals(
      journal.highWater?.releaseSequence,
      2,
      "rejected admissions preserve floor",
    );

    const failed = await host.stage(failedPackage.bytes);
    const evaluationsBeforeFailure = hostModule.m0PayloadEvaluationsForTests();
    const failedUpdate = await host.update(
      "m3c-sequence-three-failed",
      diagnostics.revision,
      failed.packageSha256,
    );
    assertEquals(
      failedUpdate.status,
      "failed_restored",
      "sequence three restores the previous healthy runtime",
    );
    diagnostics = host.diagnostics() as {
      revision: number;
      selectedPackageSha256: string | null;
    };
    assertEquals(
      diagnostics.selectedPackageSha256,
      first.packageSha256,
      "failed sequence three retains sequence one selection",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluationsBeforeFailure + 2,
      "failed candidate and restored runtime are evaluated exactly once each",
    );
    journal = await readJournal(id, featureId);
    assertEquals(journal.highWater?.releaseSequence, 3, "failed update floor");
    assertEquals(
      journal.highWater?.packageSha256,
      failed.packageSha256,
      "failed update identity remains at floor",
    );
    await host.close();
    host = null;
    clean = true;
  } finally {
    if (host) await host.close();
    if (clean) await removeTestRoots(id);
  }
}

async function testAuthorizationGetterReentrySnapshotsPolicyAndClose(): Promise<
  void
> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const authority = await createSigningAuthority();
  const fixture = await signedPackage({ authority, featureId });
  let reentryCode: string | null = null;
  const authorization = {
    trustKind: "core-system-principal" as const,
    get policy() {
      try {
        signedModule.createSignedFeatureHostForTests(
          id,
          featureId,
          true,
          fixture.authorization,
        );
      } catch (error) {
        if (error instanceof signedModule.M3cSignedFacadeError) {
          reentryCode = error.code;
        }
      }
      return fixture.authorization.policy;
    },
  };
  let host: Host | null = null;
  let reopened: Host | null = null;
  let clean = false;
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      { excludeWindowsForTests: true },
    );
    assertEquals(reentryCode, "owner-active", "getter reentry is rejected");
    Reflect.set(fixture.authorization.policy, "minimumReleaseSequence", 99);
    await host.stage(fixture.bytes);
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations,
      "snapshotted policy staging is inert",
    );
    await host.close();
    host = null;

    reopened = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorizationFor(authority, featureId),
      { excludeWindowsForTests: true },
    );
    await reopened.close();
    reopened = null;
    clean = true;
  } finally {
    if (host) await host.close();
    if (reopened) await reopened.close();
    if (clean) await removeTestRoots(id);
  }
}

async function testPolicyArrayBoundsPrecedeElementReads(): Promise<void> {
  const id = testId();
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  let capabilityReads = 0;
  const hugeCapabilities = new Proxy([] as string[], {
    get(target, property, receiver) {
      if (property === "length") return 17;
      if (typeof property === "string" && /^\d+$/.test(property)) {
        capabilityReads += 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const capabilitiesAuthorization = {
    trustKind: "core-system-principal" as const,
    policy: {
      ...fixture.authorization.policy,
      allowedCapabilities: hugeCapabilities,
    },
  };
  await assertFacadeRejects(
    signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      capabilitiesAuthorization,
    ),
    "invalid-policy",
  );
  assertEquals(capabilityReads, 0, "oversized capability elements were read");
  assert(
    !featureRoot("floorp-hotfix-signed-tests-v1", id, featureId).exists(),
    "invalid policy created a journal root",
  );
  assert(
    !featureRoot("floorp-signed-package-cache-v1", id, featureId).exists(),
    "invalid policy created a cache root",
  );

  let keyReads = 0;
  const hugeKeys = new Proxy(
    [] as { keyId: string; publicKey: string }[],
    {
      get(target, property, receiver) {
        if (property === "length") return 17;
        if (typeof property === "string" && /^\d+$/.test(property)) {
          keyReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    },
  );
  const keysAuthorization = {
    trustKind: "core-system-principal" as const,
    policy: {
      ...fixture.authorization.policy,
      trustedKeys: hugeKeys,
    },
  };
  await assertFacadeRejects(
    signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      keysAuthorization,
    ),
    "invalid-policy",
  );
  assertEquals(keyReads, 0, "oversized trusted-key elements were read");
}

async function testSignedRuntimeInterruption(
  operation: "stage" | "install" | "enable",
) {
  const id = testId();
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  const pref = "nora.startup.mode";
  const prefs = Services.prefs;
  const had = prefs.prefHasUserValue(pref);
  const mode = prefs.getStringPref(pref, "");
  const restore = () => {
    if (had) prefs.setStringPref(pref, mode);
    else prefs.clearUserPref(pref);
  };
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    fixture.authorization,
    { excludeWindowsForTests: true },
  );
  try {
    const before = hostModule.m0PayloadEvaluationsForTests();
    const selected = operation === "stage"
      ? null
      : await host.stage(fixture.bytes);
    if (operation === "enable") {
      const installed = await host.install(
        "install-guard",
        0,
        selected!.packageSha256,
      );
      assertEquals(installed.status, "succeeded", "disabled control");
    }
    const request = () =>
      operation === "stage"
        ? host.stage(fixture.bytes)
        : operation === "install"
        ? host.install("install-stale", 0, selected!.packageSha256)
        : host.enable("enable-stale", 2);
    const path = journalFile(id, featureId).path;
    const journal = await IOUtils.readUTF8(path);
    const metadata = JSON.stringify(host.metadata());
    const state = JSON.stringify(host.diagnostics());
    const pending = request();
    prefs.setStringPref(pref, "release");
    const denied = request();
    // Restore before either queue entry can run. Neither gets a new grant.
    restore();
    const replies = await Promise.allSettled([pending, denied]);
    for (const [index, reply] of replies.entries()) {
      assert(
        reply.status === "rejected" &&
          reply.reason instanceof signedModule.M3cSignedFacadeError &&
          reply.reason.code === "invalid-policy",
        operation + " rejected after runtime interruption " + index,
      );
    }
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      before,
      "zero evaluations",
    );
    assertEquals(await IOUtils.readUTF8(path), journal, "journal unchanged");
    assertEquals(
      JSON.stringify(host.metadata()),
      metadata,
      "catalog unchanged",
    );
    assertEquals(
      JSON.stringify(host.diagnostics()),
      state,
      "unchanged selection",
    );
    const fresh = await request();
    if ("status" in fresh) {
      assertEquals(fresh.status, "succeeded", "current command works");
    } else {assertEquals(
        fresh.version,
        "same-display-label",
        "current stage works",
      );}
    if (operation === "enable") {
      assertEquals(
        hostModule.m0PayloadEvaluationsForTests(),
        before + 1,
        "only fresh command evaluated",
      );
      prefs.setStringPref(pref, "release");
      const revision = (host.diagnostics() as { revision: number }).revision;
      assertEquals(
        (await host.disable("disable-guard", revision)).status,
        "succeeded",
        "Core can always stop the host",
      );
    }
  } finally {
    restore();
    await host.close();
    await removeTestRoots(id);
  }
}

export async function interruptAtCacheRead<T>(
  id: string,
  featureId: string,
  target: string,
  interrupt: () => void,
  run: () => Promise<T>,
): Promise<T> {
  // The package bytes are ready but the provider has not yet read
  // current data. Revoke this command's grant in that interval.
  const file = featureRoot(
    "floorp-signed-package-cache-v1",
    id,
    featureId,
  );
  file.append(target);
  const io: typeof IOUtils = Components.utils.getGlobalForObject(
    signedModule.createSignedFeatureHostForTests,
  ).IOUtils;
  const read = Object.getOwnPropertyDescriptor(io, "read");
  assert(
    read && typeof read.value === "function",
    "cache reader available",
  );
  let intercepted = 0;
  try {
    Object.defineProperty(io, "read", {
      ...read,
      value(...args: Parameters<typeof IOUtils.read>) {
        const result: Promise<Uint8Array> = read.value.apply(io, args);
        if (
          args[0] !== file.path ||
          args[1]?.maxBytes !== FEATURE_PACKAGE_MAX_BYTES + 1
        ) return result;
        return result.then((bytes) => {
          intercepted++;
          interrupt();
          return bytes;
        });
      },
    });
    const result = await run();
    assertEquals(intercepted, 1, "only the requested envelope read once");
    return result;
  } finally {
    Object.defineProperty(io, "read", read);
  }
}

async function testSignedSelectionInterrupted(
  operation: "install" | "update" | "rollback" | "enable" | "reopen",
  point: "cache" | "preflight" | "prepared" | "selection",
  live = false,
) {
  const { FINDBAR_PLACEMENT_DEFINITION: { featureId, fixtures } } = ChromeUtils
    .importESModule(
      "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
    ) as typeof import("../FindbarPlacement.sys.mts");
  const id = testId();
  const key = await createSigningAuthority();
  const auth = authorizationFor(key, featureId);
  const pref = "nora.startup.mode";
  let armed = false, revoked = false, prepared = false, readsAfterLoss = 0;
  let dataReads = 0;
  let writes = 0;
  const quarantine = Promise.withResolvers<boolean>();
  function interrupt(at: typeof point) {
    if (!armed || at !== point || revoked) return;
    const had = Services.prefs.prefHasUserValue(pref);
    const mode = Services.prefs.getStringPref(pref, "");
    try {
      Services.prefs.setStringPref(pref, "release");
      revoked = true;
    } finally {
      if (had) Services.prefs.setStringPref(pref, mode);
      else Services.prefs.clearUserPref(pref);
    }
  }
  const authorization = {
    ...auth,
    policy: { ...auth.policy, allowedCapabilities: [featureId] },
  };
  const hooks: Hooks = {
    isolatedWindowPolicyForTests: true,
    excludeWindowsForTests: true,
    readFindbarDataForTests() {
      dataReads++;
      if (armed && revoked) readsAfterLoss++;
      interrupt(prepared ? "selection" : "preflight");
      return Promise.resolve(null);
    },
    afterDurableWriteForTests(snapshot) {
      if (armed) {
        writes++;
        if (snapshot.blockedReason === "findbar-process-unavailable") {
          quarantine.resolve(true);
        }
      }
      const pending = snapshot.pending as Record<string, unknown> | null;
      if (pending?.txId !== "interrupted" || pending.phase !== "PREPARED") {
        return;
      }
      prepared = true;
      interrupt("prepared");
    },
  };
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    authorization,
    hooks,
  );
  async function stage(version: "v1" | "v2") {
    const { compatibility, source } = fixtures[version];
    const bytes = await signFeaturePackage(
      {
        featureId,
        version,
        compatibility,
        releaseSequence: version === "v1" ? 1 : 2,
      },
      source,
      key.keyId,
      key.keyPair.privateKey,
    );
    return (await host.stage(bytes)).packageSha256;
  }
  try {
    const revision = () => Number(host.diagnostics().revision);
    const first = await stage("v1");
    const second = await stage("v2");
    if (operation !== "install") {
      assertEquals(
        (await host.install("setup", revision(), first)).status,
        "succeeded",
        "install v1",
      );
    }
    if (operation === "reopen") {
      assertEquals(
        (await host.enable("verify", revision())).status,
        "succeeded",
        "verified v1 fallback",
      );
      assertEquals(
        (await host.update("upgrade", revision(), second)).status,
        "succeeded",
        "v2 active before close",
      );
      await host.close();
      const reopen = async () => {
        host = await signedModule.reopenSignedFeatureHostForTests(
          id,
          featureId,
          true,
          authorization,
          hooks,
        );
      };
      const count = hostModule.m0PayloadEvaluationsForTests;
      const evaluations = count();
      const consulted = dataReads;
      armed = true;
      await interruptAtCacheRead(
        id,
        featureId,
        second,
        () => interrupt("cache"),
        () => assertFacadeRejects(reopen(), "dev-test-only"),
      );
      armed = false;
      assert(revoked, "opening grant lost during verification");
      assertEquals(dataReads, consulted, "revoked recovery cannot read data");
      assertEquals(count(), evaluations, "neither package evaluated");
      // Startup reserves its transaction before consulting the package.
      // Losing the grant says nothing about either package's eligibility.
      assertEquals(writes, 1, "only the original startup reservation written");
      const { lifecycle, highWater } = await readJournal(id, featureId);
      const pending = lifecycle.pending as Record<string, unknown>;
      const attempt = lifecycle.attempt as Record<string, unknown>;
      assertEquals(pending.op, "startup_recovery", "ordinary startup");
      assertEquals(pending.phase, "PREPARED", "reservation retained");
      assertEquals(pending.targetDigest, second, "same target");
      assert(typeof pending.txId === "string", "reserved transaction ID");
      assertEquals(attempt.originTxId, pending.txId, "same attempt");
      assertEquals(
        JSON.stringify(attempt.attemptedDigests),
        "[]",
        "no attempt consumed",
      );
      assertEquals(
        JSON.stringify(attempt.rejectedDigests),
        "[]",
        "no package rejected",
      );
      assertEquals(lifecycle.blockedReason, null, "no quarantine");
      assertEquals(lifecycle.desiredEnabled, true, "enabled intent preserved");
      assertEquals(lifecycle.selectedDigest, second, "still selected v2");
      assertEquals(lifecycle.rollbackDigest, first, "v1 still eligible");
      assertEquals(highWater?.packageSha256, second, "release floor retained");
      await reopen();
      const result = host.queryOutcome(pending.txId);
      assert(
        result !== "outcome_unknown_or_expired",
        "original transaction resumed",
      );
      assertEquals(result.status, "succeeded", "recovery complete");
      assertEquals(result.selectedVersion, second, "same v2 restored");
      assert(dataReads > consulted, "new grant can consult current data");
      assertEquals(count(), evaluations + 1, "v2 evaluated exactly once");
      assertEquals(
        host.diagnostics().blocked,
        false,
        "available after restart",
      );
      assertEquals(
        (await host.disable("final-stop", revision())).status,
        "succeeded",
        "Core can stop the restored owner",
      );
      return;
    }
    if (operation === "rollback") {
      assertEquals(
        (await host.enable("start", revision())).status,
        "succeeded",
        "verify v1",
      );
      assertEquals(
        (await host.disable("stop", revision())).status,
        "succeeded",
        "stop v1",
      );
      assertEquals(
        (await host.update("replace", revision(), second)).status,
        "succeeded",
        "select v2",
      );
    }
    if (live) {
      assertEquals(
        (await host.enable("live", revision())).status,
        "succeeded",
        "live owner before interrupted command",
      );
    }
    const before = host.diagnostics();
    const path = journalFile(id, featureId).path;
    const saved = await IOUtils.read(path);
    const count = hostModule.m0PayloadEvaluationsForTests;
    const evaluations = count();
    const target = operation === "update" ? second : first;
    const request = (tx: string) =>
      operation === "rollback" || operation === "enable"
        ? host[operation](tx, revision())
        : host[operation](tx, revision(), target);
    const previousReads = dataReads;
    armed = true;
    if (live) {
      // The live child's own policy observer independently revokes the
      // owner. Only Core may record that fault, never the stale command.
      const previous = await readJournal(id, featureId);
      await assertFacadeRejects(request("interrupted"), "quarantined");
      assert(revoked, "live owner lost permission during preflight");
      assert(
        await waitForCommand(quarantine.promise, 8000),
        "Core recorded the lost child",
      );
      assert(!prepared, "no transaction started during revocation");
      assertEquals(
        host.queryOutcome("interrupted"),
        "outcome_unknown_or_expired",
        "no command receipt",
      );
      const journal = await readJournal(id, featureId);
      assertEquals(journal.lifecycle.pending, null, "nothing pending");
      assertEquals(
        journal.lifecycle.selectedDigest,
        before.selectedPackageSha256,
        "same live selection",
      );
      assertEquals(
        journal.highWater?.packageSha256,
        previous.highWater?.packageSha256,
        "same floor",
      );
      assertEquals(
        host.diagnostics().blocked,
        true,
        "restoring mode cannot clear quarantine",
      );
      await assertFacadeRejects(request("fresh"), "quarantined");
      assertEquals(writes, 1, "only the Core quarantine was persisted");
      assertEquals(readsAfterLoss, 0, "no additional data access");
      assertEquals(count(), evaluations, "no candidate or fallback evaluated");
      return;
    }
    if (point === "preflight" || point === "cache") {
      if (point === "cache") {
        await interruptAtCacheRead(
          id,
          featureId,
          target,
          () => interrupt("cache"),
          () => assertFacadeRejects(request("interrupted"), "invalid-policy"),
        );
        assertEquals(
          dataReads,
          previousReads,
          "no data read from a revoked request",
        );
      } else {
        await assertFacadeRejects(request("interrupted"), "invalid-policy");
      }
      assert(!prepared, "no PREPARED after authority loss");
      assertEquals(writes, 0, "no durable write");
      assert(bytesEqual(await IOUtils.read(path), saved), "journal unchanged");
      assertEquals(
        host.queryOutcome("interrupted"),
        "outcome_unknown_or_expired",
        "no command receipt",
      );
    } else {
      const result = await request("interrupted");
      assert(prepared, "PREPARED reached");
      assertEquals(
        result.status,
        "failed_restored",
        "stale selection not committed",
      );
      const journal = await readJournal(id, featureId);
      assertEquals(
        journal.lifecycle.pending,
        null,
        "pending transaction cleared",
      );
      assertEquals(
        journal.highWater?.packageSha256,
        operation === "install" ? first : second,
        "release floor preserved",
      );
    }
    armed = false;
    assert(revoked, "temporary permission loss injected");
    assertEquals(readsAfterLoss, 0, "no extra data access after revocation");
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      before.selectedPackageSha256,
      "same selection",
    );
    assertEquals(host.diagnostics().desiredEnabled, false, "still inactive");
    assertEquals(
      count(),
      evaluations,
      "revocation cannot evaluate a candidate",
    );
    assertEquals(
      (await request("fresh")).status,
      "succeeded",
      "fresh admission",
    );
    if (point === "cache") {
      assert(dataReads > previousReads, "the new grant can read current data");
    }
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      target,
      "new selection",
    );
    if (operation === "enable") {
      assertEquals(
        count(),
        evaluations + 1,
        "only the newly authorized request activated",
      );
      assertEquals(
        (await host.disable("final-stop", revision())).status,
        "succeeded",
        "Core can stop it",
      );
      return;
    }
    assertEquals(
      count(),
      evaluations,
      "no payload evaluated for inactive commands",
    );
  } finally {
    await host.close();
    await removeTestRoots(id);
  }
}

async function testSignedActivationInterruptedAfterWrite() {
  const id = testId();
  const fixture = await signedPackage();
  const pref = "nora.startup.mode";
  const prefs = Services.prefs;
  const mode = prefs.getStringPref(pref, "");
  const had = prefs.prefHasUserValue(pref);
  let armed = false, interrupted = false;
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    "m3c-signed-test",
    true,
    fixture.authorization,
    {
      excludeWindowsForTests: true,
      afterDurableWriteForTests() {
        if (!armed || interrupted) return;
        interrupted = true;
        try {
          prefs.setStringPref(pref, "release");
        } finally {
          if (had) prefs.setStringPref(pref, mode);
          else prefs.clearUserPref(pref);
        }
      },
    },
  );
  try {
    const initial = hostModule.m0PayloadEvaluationsForTests();
    const staged = await host.stage(fixture.bytes);
    const installed = await host.install(
      "install-first",
      0,
      staged.packageSha256,
    );
    assertEquals(installed.status, "succeeded", "installed while disabled");
    armed = true;
    const outcome = await host.enable("interrupted-enable", 2);
    assert(interrupted, "runtime lost after durable transaction start");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      initial,
      "revoked transaction evaluates no source",
    );
    assertEquals(
      outcome.status,
      "failed_restored",
      "old disabled selection restored",
    );
    assertEquals(host.diagnostics().desiredEnabled, false, "no enabled intent");
    assertEquals(host.windowIdsForTests().length, 0, "no registered window");
    const fresh = await host.enable(
      "new-enable",
      host.diagnostics().revision as number,
    );
    assertEquals(
      fresh.status,
      "succeeded",
      "new admission after runtime restored",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      initial + 1,
      "fresh code only",
    );
  } finally {
    await host.close();
    await removeTestRoots(id);
  }
}

async function testInvalidModeAndInternalRootHaveNoFilesystemEffects(): Promise<
  void
> {
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  const modeId = testId();
  const previousMode = Services.prefs.getStringPref("nora.startup.mode", "");
  const hadUserMode = Services.prefs.prefHasUserValue("nora.startup.mode");
  let syncError: unknown = null;
  let unexpectedPromise: Promise<unknown> | null = null;
  try {
    Services.prefs.setStringPref("nora.startup.mode", "release");
    try {
      unexpectedPromise = signedModule.createSignedFeatureHostForTests(
        modeId,
        featureId,
        true,
        fixture.authorization,
      );
    } catch (error) {
      syncError = error;
    }
    assert(
      syncError instanceof signedModule.M3cSignedFacadeError,
      "non-dev mode was not rejected synchronously",
    );
    assertEquals(syncError.code, "dev-test-only", "startup mode category");
    if (unexpectedPromise) await unexpectedPromise.catch(() => undefined);
    assert(
      !featureRoot(
        "floorp-hotfix-signed-tests-v1",
        modeId,
        featureId,
      ).exists(),
      "non-dev mode created a journal root",
    );
    assert(
      !featureRoot(
        "floorp-signed-package-cache-v1",
        modeId,
        featureId,
      ).exists(),
      "non-dev mode created a cache root",
    );
  } finally {
    if (hadUserMode) {
      Services.prefs.setStringPref("nora.startup.mode", previousMode);
    } else {
      Services.prefs.clearUserPref("nora.startup.mode");
    }
  }

  const directId = testId();
  const options = {
    testId: directId,
    identityCatalog: { featureId },
  } as unknown as Parameters<
    typeof hostModule.M0FeatureHost.openSignedForTests
  >[2];
  let rejected = false;
  try {
    await hostModule.M0FeatureHost.openSignedForTests(
      "/not-the-derived-signed-root",
      true,
      options,
    );
  } catch (error) {
    assert(
      typeof error === "object" && error !== null &&
        "message" in error && typeof error.message === "string",
      "direct root validation error type",
    );
    assertEquals(
      error.message,
      "invalid signed test identity",
      "direct root validation category",
    );
    rejected = true;
  }
  assert(rejected, "internal open accepted an unrelated root");
  assert(
    !featureRoot(
      "floorp-hotfix-signed-tests-v1",
      directId,
      featureId,
    ).exists(),
    "invalid direct root created a journal root",
  );
}

async function testSafeErrorsAreFreshAndBoundedForHostileThrows(): Promise<
  void
> {
  const featureId = "m3c-signed-test";
  const fixture = await signedPackage();
  const hooksThatThrow = (thrown: unknown): Hooks =>
    Object.defineProperty({}, "excludeWindowsForTests", {
      get() {
        throw thrown;
      },
    }) as Hooks;
  const forged = { code: "private-error-text", message: "private detail" };
  const branded = new signedModule.M3cSignedFacadeError("invalid-policy");
  let stringificationAttempts = 0;
  const hostileProxy = new Proxy({}, {
    getPrototypeOf() {
      throw new Error("hostile prototype trap");
    },
    get(_target, property) {
      if (property === Symbol.toPrimitive) {
        stringificationAttempts += 1;
        return () => {
          stringificationAttempts += 1;
          throw new Error("hostile coercion");
        };
      }
      return undefined;
    },
  });
  const cases: {
    readonly thrown: unknown;
    readonly expectedCode: string;
  }[] = [
    { thrown: forged, expectedCode: "operation-failed" },
    { thrown: branded, expectedCode: "invalid-policy" },
    { thrown: hostileProxy, expectedCode: "operation-failed" },
  ];
  for (const [index, testCase] of cases.entries()) {
    const id = testId();
    const outward = await assertFacadeRejects(
      signedModule.createSignedFeatureHostForTests(
        id,
        featureId,
        true,
        fixture.authorization,
        hooksThatThrow(testCase.thrown),
      ),
      testCase.expectedCode,
    );
    assert(outward !== testCase.thrown, "outward error was not fresh");
    assert(
      !featureRoot("floorp-hotfix-signed-tests-v1", id, featureId).exists(),
      "hostile error created a journal root",
    );
    if (index === 2) {
      assertEquals(
        stringificationAttempts,
        0,
        "hostile proxy was stringified",
      );
    }
  }
}

async function testChangedMinimumPolicyOnReopenPreservesJournalFloor(): Promise<
  void
> {
  const id = testId();
  const featureId = "m3c-policy-reopen";
  const authority = await createSigningAuthority();
  const fixture = await signedPackage({ authority, featureId });
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let host: Host | null = null;
  let reopened: Host | null = null;
  let clean = false;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    const staged = await host.stage(fixture.bytes);
    const installed = await host.install(
      "m3c-policy-install",
      0,
      staged.packageSha256,
    );
    assertEquals(installed.status, "succeeded", "policy package install");
    const beforeEnable = host.diagnostics() as { revision: number };
    const enabled = await host.enable(
      "m3c-policy-enable",
      beforeEnable.revision,
    );
    assertEquals(enabled.status, "succeeded", "policy package enable");
    const evaluationsBeforeReopen = hostModule.m0PayloadEvaluationsForTests();
    await host.close();
    host = null;

    reopened = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorizationFor(authority, featureId, 2),
      { excludeWindowsForTests: true },
    );
    const diagnostics = reopened.diagnostics() as {
      blocked: boolean;
      selectedPackageSha256: string | null;
    };
    assert(diagnostics.blocked, "raised minimum did not block the old package");
    assertEquals(
      diagnostics.selectedPackageSha256,
      staged.packageSha256,
      "reopen retained the recorded package identity",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluationsBeforeReopen,
      "current minimum rejection evaluated no source",
    );
    const journal = await readJournal(id, featureId);
    assertEquals(journal.highWater?.releaseSequence, 1, "policy reopen floor");
    assertEquals(
      journal.highWater?.packageSha256,
      staged.packageSha256,
      "policy reopen identity",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests() > baselineEvaluations,
      true,
      "initial healthy version was evaluated",
    );
    await reopened.close();
    reopened = null;
    clean = true;
  } finally {
    if (host) await host.close();
    if (reopened) await reopened.close();
    if (clean) await removeTestRoots(id);
  }
}

async function testTwoSignedFeaturesRemainIsolated(): Promise<void> {
  const id = testId();
  const firstFeature = "m3c-isolation-first";
  const secondFeature = "m3c-isolation-second";
  const authority = await createSigningAuthority();
  const firstPackage = await signedPackage({
    authority,
    featureId: firstFeature,
  });
  const secondPackage = await signedPackage({
    authority,
    featureId: secondFeature,
  });
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let firstHost: Host | null = null;
  let secondHost: Host | null = null;
  let clean = false;
  try {
    firstHost = await signedModule.createSignedFeatureHostForTests(
      id,
      firstFeature,
      true,
      firstPackage.authorization,
      { excludeWindowsForTests: true },
    );
    secondHost = await signedModule.createSignedFeatureHostForTests(
      id,
      secondFeature,
      true,
      secondPackage.authorization,
      { excludeWindowsForTests: true },
    );
    const first = await firstHost.stage(firstPackage.bytes);
    const second = await secondHost.stage(secondPackage.bytes);
    const firstInstall = await firstHost.install(
      "m3c-isolated-first-install",
      0,
      first.packageSha256,
    );
    const secondInstall = await secondHost.install(
      "m3c-isolated-second-install",
      0,
      second.packageSha256,
    );
    assertEquals(firstInstall.status, "succeeded", "first feature install");
    assertEquals(secondInstall.status, "succeeded", "second feature install");
    const firstBeforeEnable = firstHost.diagnostics() as { revision: number };
    const enabled = await firstHost.enable(
      "m3c-isolated-first-enable",
      firstBeforeEnable.revision,
    );
    assertEquals(enabled.status, "succeeded", "first feature enable");
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations + 1,
      "only the enabled feature evaluated",
    );
    const firstJournal = await readJournal(id, firstFeature);
    const secondJournal = await readJournal(id, secondFeature);
    assertEquals(
      firstJournal.highWater?.packageSha256,
      first.packageSha256,
      "first feature journal identity",
    );
    assertEquals(
      secondJournal.highWater?.packageSha256,
      second.packageSha256,
      "second feature journal identity",
    );
    assertEquals(
      firstJournal.lifecycle.desiredEnabled,
      true,
      "first feature desired state",
    );
    assertEquals(
      secondJournal.lifecycle.desiredEnabled,
      false,
      "second feature desired state",
    );
    await firstHost.close();
    firstHost = null;
    await secondHost.close();
    secondHost = null;
    clean = true;
  } finally {
    if (firstHost) await firstHost.close();
    if (secondHost) await secondHost.close();
    if (clean) await removeTestRoots(id);
  }
}

async function testPartialInitializationCleanupPreservesSiblingAndRetries(): Promise<
  void
> {
  const id = testId();
  const siblingFeature = "m3c-partial-sibling";
  const targetFeature = "m3c-partial-target";
  const authority = await createSigningAuthority();
  const siblingPackage = await signedPackage({
    authority,
    featureId: siblingFeature,
  });
  const targetPackage = await signedPackage({
    authority,
    featureId: targetFeature,
  });
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let sibling: Host | null = null;
  let retry: Host | null = null;
  let clean = false;
  try {
    sibling = await signedModule.createSignedFeatureHostForTests(
      id,
      siblingFeature,
      true,
      siblingPackage.authorization,
      { excludeWindowsForTests: true },
    );
    await sibling.close();
    sibling = null;
    assert(
      featureRoot(
        "floorp-hotfix-signed-tests-v1",
        id,
        siblingFeature,
      ).exists(),
      "sibling journal root was not created",
    );
    assert(
      featureRoot(
        "floorp-signed-package-cache-v1",
        id,
        siblingFeature,
      ).exists(),
      "sibling cache root was not created",
    );

    await assertFacadeRejects(
      signedModule.createSignedFeatureHostForTests(
        id,
        targetFeature,
        true,
        targetPackage.authorization,
        {
          excludeWindowsForTests: true,
          failInitialJournalForTests: true,
        },
      ),
      "invalid-journal",
    );
    assert(
      !featureRoot(
        "floorp-hotfix-signed-tests-v1",
        id,
        targetFeature,
      ).exists(),
      "partial journal feature root was not removed",
    );
    assert(
      !featureRoot(
        "floorp-signed-package-cache-v1",
        id,
        targetFeature,
      ).exists(),
      "partial cache feature root was not removed",
    );
    assert(
      featureRoot(
        "floorp-hotfix-signed-tests-v1",
        id,
        siblingFeature,
      ).exists(),
      "partial cleanup removed sibling journal",
    );
    assert(
      featureRoot(
        "floorp-signed-package-cache-v1",
        id,
        siblingFeature,
      ).exists(),
      "partial cleanup removed sibling cache",
    );

    retry = await signedModule.createSignedFeatureHostForTests(
      id,
      targetFeature,
      true,
      targetPackage.authorization,
      { excludeWindowsForTests: true },
    );
    await retry.close();
    retry = null;
    clean = true;
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations,
      "partial initialization and retry evaluate no source",
    );
  } finally {
    if (sibling) await sibling.close();
    if (retry) await retry.close();
    if (clean) await removeTestRoots(id);
  }
}

async function testMissingAndCorruptJournalReopenDoesNotRewrite(): Promise<
  void
> {
  const id = testId();
  const featureId = "m3c-journal-reopen";
  const fixture = await signedPackage({ featureId });
  const baselineEvaluations = hostModule.m0PayloadEvaluationsForTests();
  let host: Host | null = null;
  let clean = false;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      fixture.authorization,
      { excludeWindowsForTests: true },
    );
    await host.close();
    host = null;
    const recordFile = journalFile(id, featureId);
    const original = await IOUtils.read(recordFile.path);
    await IOUtils.remove(recordFile.path);
    await assertFacadeRejects(
      signedModule.reopenSignedFeatureHostForTests(
        id,
        featureId,
        true,
        fixture.authorization,
        { excludeWindowsForTests: true },
      ),
      "repair-required",
    );
    assert(!recordFile.exists(), "missing journal was recreated");

    const tempFile = featureRoot(
      "floorp-hotfix-signed-tests-v1",
      id,
      featureId,
    );
    tempFile.append("state.json.tmp");
    await IOUtils.write(tempFile.path, original.slice(0, 8), {
      mode: "create",
    });
    await assertFacadeRejects(
      signedModule.reopenSignedFeatureHostForTests(
        id,
        featureId,
        true,
        fixture.authorization,
        { excludeWindowsForTests: true },
      ),
      "repair-required",
    );
    assert(tempFile.exists(), "partial journal temp evidence is preserved");
    assert(!recordFile.exists(), "partial journal was not initialized");
    await IOUtils.remove(tempFile.path);

    await IOUtils.write(recordFile.path, original);
    const corrupt = encoder.encode("{");
    await IOUtils.write(recordFile.path, corrupt);
    await assertFacadeRejects(
      signedModule.reopenSignedFeatureHostForTests(
        id,
        featureId,
        true,
        fixture.authorization,
        { excludeWindowsForTests: true },
      ),
      "invalid-journal",
    );
    assert(
      bytesEqual(await IOUtils.read(recordFile.path), corrupt),
      "corrupt journal was overwritten",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      baselineEvaluations,
      "invalid journal reopen evaluates no source",
    );
    clean = true;
  } finally {
    if (host) await host.close();
    if (clean) await removeTestRoots(id);
  }
}

const tests: TestCase[] = [
  {
    name:
      "signed stage is inert, install/enable and reopen use package identity",
    fn: testSignedStageInstallEnableAndReopen,
  },
  {
    name: "stage-only metadata must be restaged after close and reopen",
    fn: testStageMustBeRestagedAfterReopen,
  },
  {
    name: "signed reopen reclaims a cache entry and keeps rollback usable",
    fn: testReopenReclaimsOnlyUnreferencedPackages,
  },
  {
    name:
      "signed inactive updates report capacity without dropping receipts or enabling",
    fn: () => testFullInactiveCatalog(false),
  },
  {
    name:
      "a missing historical envelope does not make room for another identity",
    fn: () => testFullInactiveCatalog(true),
  },
  ...(["disable", "update"] as const).map((operation) => ({
    name: "signed " + operation +
      " persists only referenced packages from a full catalog",
    fn: () => testOnlyReferencedPackagesSurviveWrite(operation),
  })),
  {
    name:
      "signed sequence floors survive rollback, replay, rejected admission and restoration",
    fn: testSequenceFloorRollbackReplayAndFailedRestoration,
  },
  {
    name:
      "authorization getters cannot reenter an owner and policy is snapshotted",
    fn: testAuthorizationGetterReentrySnapshotsPolicyAndClose,
  },
  {
    name: "policy array bounds are checked before element reads",
    fn: testPolicyArrayBoundsPrecedeElementReads,
  },
  ...(["stage", "install", "enable"] as const).map((operation) => ({
    name: "signed " + operation +
      " cannot retain admission through runtime revocation",
    fn: () => testSignedRuntimeInterruption(operation),
  })),
  {
    name:
      "durable enable cannot reach evaluation after losing its runtime permission",
    fn: testSignedActivationInterruptedAfterWrite,
  },
  {
    name:
      "UV-05/08/22/26 lost opening grant preserves the signed startup reservation",
    fn: () => testSignedSelectionInterrupted("reopen", "cache"),
  },
  ...([
    ["install", "cache"],
    ["enable", "cache"],
    ["update", "cache"],
    ["rollback", "cache"],
    ["install", "preflight"],
    ["enable", "preflight"],
    ["update", "preflight"],
    ["rollback", "preflight"],
    ["install", "prepared"],
    ["update", "prepared"],
    ["rollback", "prepared"],
    ["rollback", "selection"],
  ] as const).map(([op, point]) => ({
    name: `UV-26 inactive ${op} loses permission at ${point}`,
    fn: () => testSignedSelectionInterrupted(op, point),
  })),
  ...(["update", "rollback"] as const).map((op) => ({
    name: `UV-26 live ${op} loses permission at preflight`,
    fn: () => testSignedSelectionInterrupted(op, "preflight", true),
  })),
  {
    name: "mode and internal signed-root checks precede filesystem effects",
    fn: testInvalidModeAndInternalRootHaveNoFilesystemEffects,
  },
  {
    name: "facade errors are fresh and bounded for hostile thrown values",
    fn: testSafeErrorsAreFreshAndBoundedForHostileThrows,
  },
  {
    name: "reopen uses the changed current minimum without lowering the floor",
    fn: testChangedMinimumPolicyOnReopenPreservesJournalFloor,
  },
  {
    name: "two signed feature IDs have isolated journals and lifecycle state",
    fn: testTwoSignedFeaturesRemainIsolated,
  },
  {
    name: "partial initialization cleanup preserves siblings and permits retry",
    fn: testPartialInitializationCleanupPreservesSiblingAndRetries,
  },
  {
    name: "missing and corrupt journal reopen does not rewrite state",
    fn: testMissingAndCorruptJournalReopenDoesNotRewrite,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedExecutionAcceptance.test.mts", tests);
}
