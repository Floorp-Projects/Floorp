// SPDX-License-Identifier: MPL-2.0

// Test-only Core adapter for one profile key. Neither the pinned scripts nor
// the real searchBarTop setting are readers or writers of this namespace.
import {
  decode,
  MAX_BYTES,
  supports,
  UUID,
  valid,
} from "../FindbarTrialData.ts";
import { M3cSerialQueue } from "../M3cSerialQueue.ts";
import type { M3cPreparedOperation } from "../M3cSerialQueue.types.ts";
import { isEligibleFeatureWindow } from "../WindowIdentity.sys.mts";
import type { M0DurableWriteObserverForTests } from "../FeatureHost.sys.mts";
import type { PlacementRead } from "./FindbarDataExperiment.types.ts";

const { createFeatureHostForTests, FEATURE_HOST_TEST_BUILD } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
  ) as typeof import("../FeatureHost.sys.mts");
const { FINDBAR_PLACEMENT_DEFINITION: definition } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
) as typeof import("../FindbarPlacement.sys.mts");

const MAX_WRITES = 8;
const RUNTIME = "nora.startup.mode";

function allowed(win: Window, document?: Document) {
  try {
    const mode = Services.prefs.getStringPref(RUNTIME, "");
    return (mode === "dev" || mode === "test") &&
      (!document || win.document === document) && isEligibleFeatureWindow(win);
  } catch {
    return false;
  }
}

export async function openFindbarDataExperiment(
  win: Window,
  optIn: boolean,
  beforePublishForTests?: () => Promise<void>,
  afterDurableWriteForTests?: M0DurableWriteObserverForTests,
) {
  if (optIn !== true || FEATURE_HOST_TEST_BUILD !== true || !allowed(win)) {
    throw new Error("SCOPE_DENIED");
  }
  const profile = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile);
  const namespace = profile.clone();
  namespace.append("floorp-hotfix-m0-tests");
  const checkDirectory = (dir: nsIFile) => {
    if (dir.isSymlink() || !dir.isDirectory()) throw new Error("SCOPE_DENIED");
  };
  checkDirectory(profile);
  if (namespace.exists()) checkDirectory(namespace);
  // Register before awaiting the host. Even a brief permission loss or a
  // replacement document retires this grant for every bound connection.
  const doc = win.document;
  let retired = false;
  function retire() {
    if (retired) return;
    retired = true;
    win.removeEventListener("unload", documentGone);
    win.removeEventListener("pagehide", documentGone);
    Services.prefs.removeObserver(RUNTIME, policyChanged);
  }
  function documentGone(event: Event) {
    if (event.target === doc || event.target === win) retire();
  }
  function policyChanged() {
    if (!allowed(win, doc)) retire();
  }
  function assertScope() {
    if (!retired) policyChanged();
    if (retired) throw new Error("SCOPE_DENIED");
  }

  let session: Awaited<ReturnType<typeof createFeatureHostForTests>>;
  Services.prefs.addObserver(RUNTIME, policyChanged);
  try {
    win.addEventListener("unload", documentGone);
    win.addEventListener("pagehide", documentGone);
    // No caller-supplied path, namespace, feature ID, key or existing root.
    session = await createFeatureHostForTests(
      definition,
      true,
      undefined,
      false,
      { onlyWindowsForTests: [win], afterDurableWriteForTests },
    );
  } catch (error) {
    retire();
    throw error;
  }
  const { host, root } = session;
  let directory: nsIFile;
  let file: nsIFile;
  try {
    assertScope();
    const leaf = PathUtils.filename(root);
    if (
      PathUtils.parent(root) !== namespace.path ||
      !leaf.startsWith("feature-") ||
      !UUID.test(leaf.slice("feature-".length))
    ) throw new Error("SCOPE_DENIED");
    directory = namespace.clone();
    directory.append(leaf);
    file = directory.clone();
    file.append("findbar-placement.json");
  } catch (error) {
    retire();
    await session.cleanup();
    throw error;
  }
  const queue = new M3cSerialQueue(4);
  let writes = 0;
  let closed = false;

  function currentGeneration(generation: number) {
    return host.recoveryStatus === "active" &&
      host.generationForTests === generation;
  }

  function assertActive(generation: number) {
    if (closed || !currentGeneration(generation)) {
      throw new Error("FEATURE_RETIRED");
    }
    assertScope();
    for (const dir of [profile, namespace, directory]) checkDirectory(dir);
    if (file.exists() && (file.isSymlink() || !file.isFile())) {
      throw new Error("SCOPE_DENIED");
    }
  }

  async function read(
    generation: number,
    digest: string | null,
  ): Promise<PlacementRead> {
    assertActive(generation);
    if (!file.exists()) return { status: "missing" };
    const bytes = await IOUtils.read(file.path, { maxBytes: MAX_BYTES + 1 })
      .catch(() => {
        throw new Error("UNAVAILABLE");
      });
    assertActive(generation);
    return decode(bytes, digest);
  }

  async function publish(
    generation: number,
    digest: string | null,
    prior: Exclude<PlacementRead, { status: "error" }>,
    revision: string,
    json: string,
  ) {
    const stage = directory.clone();
    stage.append("findbar-placement.json." + revision + ".tmp");
    assertActive(generation);
    const expected = new TextEncoder().encode(json);
    if (expected.length > MAX_BYTES) throw new Error("INVALID_ARGUMENT");
    writes++;
    let written: number;
    try {
      written = await IOUtils.writeUTF8(stage.path, json, {
        mode: "create",
        flush: true,
      });
    } catch {
      throw new Error("UNAVAILABLE");
    }
    // The queue owns all admitted writers. Recheck after the flush,
    // just before submitting the single-record replacement. A missing
    // destination must stay missing even at publication.
    let published = false;
    try {
      assertActive(generation);
      if (written !== expected.length) throw new Error("UNAVAILABLE");
      if (beforePublishForTests) await beforePublishForTests();
      // A completed flush alone cannot prove that the bytes we are
      // about to publish are the requested record. Do this read before
      // the final comparison so a concurrent edit still wins.
      assertActive(generation);
      if (!stage.exists() || stage.isSymlink() || !stage.isFile()) {
        throw new Error("UNAVAILABLE");
      }
      const staged = await IOUtils.read(stage.path, { maxBytes: MAX_BYTES + 1 })
        .catch(() => {
          throw new Error("UNAVAILABLE");
        });
      assertActive(generation);
      if (
        staged.length !== expected.length ||
        !expected.every((byte, index) => staged[index] === byte)
      ) throw new Error("UNAVAILABLE");
      const latest = await read(generation, digest);
      if (latest.status === "error") throw new Error(latest.code);
      if (
        latest.status !== prior.status ||
        (latest.status === "present" && prior.status === "present" &&
          (latest.revision !== prior.revision ||
            latest.schemaVersion !== prior.schemaVersion ||
            latest.value !== prior.value))
      ) throw new Error("VERSION_CONFLICT");
      assertActive(generation);
      if (!stage.exists() || stage.isSymlink() || !stage.isFile()) {
        throw new Error("UNAVAILABLE");
      }
      try {
        await IOUtils.move(stage.path, file.path, {
          noOverwrite: prior.status === "missing",
        });
        published = true;
        // A submitted replacement may be durable even if this
        // generation retired while the OS operation was pending.
        assertActive(generation);
      } catch {
        let conflict = false;
        try {
          assertActive(generation);
          conflict = !published && prior.status === "missing" &&
            stage.exists() && file.exists();
        } catch {
          // Neither the grant nor the publication result is certain.
        }
        throw new Error(
          conflict ? "VERSION_CONFLICT" : "WRITE_OUTCOME_UNKNOWN",
        );
      }
    } finally {
      if (!published) {
        try {
          assertActive(generation);
          if (stage.exists() && !stage.isSymlink() && stage.isFile()) {
            await IOUtils.remove(stage.path);
          }
        } catch {
          // Session cleanup owns any remaining bounded staging files.
        }
      }
    }
  }

  // The data connection receives no lifecycle authority, paths or handles.
  function connect() {
    const generation = host.generationForTests;
    const digest = host.diagnostics.selectedDigest;
    assertActive(generation);
    function schedule<T>(prepare: () => M3cPreparedOperation<T>) {
      // A retired generation must not consume the active owner's quota.
      // Already queued work still checks authority at each I/O boundary.
      if (!closed && !currentGeneration(generation)) {
        return Promise.reject<T>(new Error("FEATURE_RETIRED"));
      }
      return queue.schedule(prepare);
    }
    return Object.freeze({
      read: () => schedule(() => () => read(generation, digest)),
      compareAndSet(
        expected: string | null,
        schemaVersion: number,
        value: unknown,
      ) {
        return schedule(() => {
          assertActive(generation);
          if (!supports(digest, schemaVersion)) {
            throw new Error("INCOMPATIBLE_SCHEMA");
          }
          if (
            (expected !== null && (typeof expected !== "string" ||
              !UUID.test(expected))) || !valid(schemaVersion, value)
          ) throw new Error("INVALID_ARGUMENT");
          return async () => {
            const prior = await read(generation, digest);
            if (prior.status === "error") throw new Error(prior.code);
            if (
              (prior.status === "missing" ? null : prior.revision) !== expected
            ) {
              throw new Error("VERSION_CONFLICT");
            }
            if (
              prior.status === "present" && prior.schemaVersion > schemaVersion
            ) {
              throw new Error("INCOMPATIBLE_SCHEMA");
            }
            if (writes >= MAX_WRITES) throw new Error("RATE_LIMITED");
            const revision = Services.uuid.generateUUID().toString().slice(
              1,
              -1,
            ).toLowerCase();
            const json = JSON.stringify({ schemaVersion, revision, value });
            await publish(generation, digest, prior, revision, json);
            return revision;
          };
        });
      },
    });
  }

  return {
    connect,
    dataPathForTests: file.path,
    diagnostics: () => host.diagnostics,
    changeCode(operation: "update" | "rollback", txId: string) {
      // Use the same serial owner as CAS. An edit already admitted must
      // finish before checking the target reader, and no later edit can
      // enter between that check and the real host's lifecycle transition.
      return queue.schedule(() => async () => {
        assertScope();
        const state = host.diagnostics;
        const generation = host.generationForTests;
        const digest = operation === "update"
          ? definition.fixtures.v2.digest
          : state.rollbackDigest;
        if (!supports(digest, 1)) throw new Error("INCOMPATIBLE_SCHEMA");
        const current = await read(generation, digest);
        if (current.status === "error") throw new Error(current.code);
        assertActive(generation);
        const result = operation === "update"
          ? await host.update(txId, state.stateRevision, "v2")
          : await host.rollback(txId, state.stateRevision);
        assertScope();
        return result;
      });
    },
    close() {
      closed = true;
      retire();
      return queue.close(async () => {
        // A quarantined host retains its root across normal shutdown.
        // Release this disposable test owner only after a proven stop.
        if (
          host.diagnostics.blockedReason ===
            "post-commit-hub-publication-failure"
        ) {
          await session.shutdownForRestartForTests();
        }
        const report = await session.cleanup();
        if (report.timedOut || report.errors.length || directory.exists()) {
          throw new Error("test host cleanup incomplete");
        }
      });
    },
  };
}
