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
import { isEligibleFeatureWindow } from "../WindowIdentity.sys.mts";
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

export async function openFindbarDataExperiment(win: Window, optIn: boolean) {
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
      { onlyWindowsForTests: [win] },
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

  function assertActive(generation: number) {
    if (
      closed || host.recoveryStatus !== "active" ||
      host.generationForTests !== generation
    ) {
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

  // The data connection receives no lifecycle authority, paths or handles.
  function connect() {
    const generation = host.generationForTests;
    const digest = host.diagnostics.selectedDigest;
    assertActive(generation);
    return Object.freeze({
      read: () => queue.schedule(() => () => read(generation, digest)),
      compareAndSet(
        expected: string | null,
        schemaVersion: number,
        value: unknown,
      ) {
        return queue.schedule(() => {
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
            assertActive(generation);
            writes++;
            try {
              await IOUtils.writeUTF8(file.path, json, {
                tmpPath: file.path + "." + revision + ".tmp",
                flush: true,
              });
              // The write can already be durable when the grant is lost.
              // Do not return a revision or roll back the current bytes.
              assertActive(generation);
            } catch {
              throw new Error("WRITE_OUTCOME_UNKNOWN");
            }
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
        const report = await session.cleanup();
        if (report.timedOut || report.errors.length || directory.exists()) {
          throw new Error("test host cleanup incomplete");
        }
      });
    },
  };
}
