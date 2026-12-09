// SPDX-License-Identifier: MPL-2.0
// Experiments client (production-ready prototype)
// - Uses Services.prefs for profile-backed persistence
// - Deterministic assignment based on installId and experiment salt
// - Prefetches variant config from configUrl and caches in prefs
// - Exports: init(options), getVariant(experimentId), getConfig(experimentId)

// NOTE:
// This module intentionally relies only on Services (global) and
// prefs-based storage so it is safe to run in ESM chrome contexts.
// Keep comments and APIs in English for upstream readability.

// Convert procedural module into a small class so callers can create instances
// (useful for tests or future multiple-context scenarios).

const ASSIGNMENTS_PREF = "floorp.experiments.assignments.v1";
const INSTALLID_PREF = "floorp.experiments.installId";
// Optional pref to override the experiments manifest URL. Useful for local testing.
const MANIFEST_URL_PREF = "floorp.experiments.manifestUrl";
const CONFIG_CACHE_PREFIX = "floorp.experiments.config."; // + experimentId + ":" + variantId
// User preference for experiment participation policy: "default", "always", or "never"
const PARTICIPATION_POLICY_PREF = "floorp.experiments.participationPolicy";
// Stored value of the last participation policy used for assignments
const LAST_POLICY_PREF = "floorp.experiments.lastPolicy";
// List of experiment IDs that the user has explicitly disabled
const DISABLED_EXPERIMENTS_PREF = "floorp.experiments.disabled";
// List of experiment IDs that the user has force-enrolled (overriding rollout)
const FORCE_ENROLLED_EXPERIMENTS_PREF = "floorp.experiments.forceEnrolled";

// IMPORTANT: The experiments manifest URL is defined inside this module.
// Edit this constant when you want to change the source for experiments.
// This enforces that the fetch target is controlled by the shipping code
// rather than passed in at runtime.
const DEFAULT_EXPERIMENTS_URL =
  "https://updates.floorp.app/experiments/experiments.json";

function nonLocalConnectionsDisabled(): boolean {
  return Services.env.get("MOZ_DISABLE_NONLOCAL_CONNECTIONS") === "1";
}

const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

import type { Experiment, Variant } from "./types.ts";
export type { Experiment } from "./types.ts";
type Assignment = {
  installId: string | null;
  variantId: string | null;
  assignedAt: string;
};
type ConfigStore = { fetchedAt: string; config: unknown };

export class ExperimentsClient {
  readonly #listeners = new Set<() => void>();
  #initializations = 0;
  experimentsUrl: string | null = null;
  experiments: Experiment[] = [];
  manifestAvailable = false;
  assignments: Record<string, Assignment> = {};
  configs: Record<string, unknown> = {};
  installId: string | null = null;
  disabledExperiments: Set<string> = new Set();
  forceEnrolledExperiments: Set<string> = new Set();
  // IMPORTANT: do NOT call async initialization (e.g. `init()`) from the
  // constructor. Calling an async method from a constructor creates a
  // fire-and-forget promise which can lead to race conditions where the
  // object is used before it's fully initialized. The shared instance
  // returned by `getInstance()` is intentionally lightweight; consumers
  // must call and await `init()` when they require the client to fetch
  // manifests/configs. This also matches the note on `getInstance()` above.
  constructor() {
    this.experimentsUrl = DEFAULT_EXPERIMENTS_URL;
  }

  // Shared singleton instance. Use ExperimentsClient.getInstance() to access.
  static instance: ExperimentsClient | null = null;

  /**
   * Return the shared ExperimentsClient instance (create if needed).
   * Note: init() is still async and must be called by the consumer when they
   * want to fetch manifests/configs. getInstance() only guarantees a single
   * shared object is returned.
   */
  static getInstance(): ExperimentsClient {
    if (!ExperimentsClient.instance) {
      ExperimentsClient.instance = new ExperimentsClient();
    }
    return ExperimentsClient.instance;
  }

  private now(): Date {
    return new Date();
  }

  private parseDateFlexible(s: string | undefined | null): Date | null {
    if (!s) return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    if (dateOnly.test(s)) {
      const [y, m, d] = (s as string).split("-").map((x) => parseInt(x, 10));
      return new Date(Date.UTC(y, m - 1, d));
    }
    const d = new Date(s as string);
    if (isNaN(d.getTime())) return null;
    return d;
  }

  private fnv1a32Hash(str: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      // Use Math.imul for safer 32-bit multiplication with guaranteed wrap-around
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  private percentFromHash(str: string): number {
    const h = this.fnv1a32Hash(str);
    return (h % 10000) / 100.0;
  }

  private getPrefString(key: string, fallback?: string | null): string | null {
    try {
      // Check if pref exists first to avoid unnecessary errors
      if (
        !Services.prefs.prefHasUserValue(key) &&
        Services.prefs.getPrefType(key) === Services.prefs.PREF_INVALID
      ) {
        return fallback ?? null;
      }
      const val = Services.prefs.getStringPref(key);
      return typeof val === "string" ? val : (fallback ?? null);
    } catch (e) {
      // Only log error if it's not a simple "pref doesn't exist" error
      if (!(e instanceof Error && e.message.includes("NS_ERROR_UNEXPECTED"))) {
        console.error(`Failed to get experiment pref "${key}": ${String(e)}`);
      }
      return fallback ?? null;
    }
  }

  private setPrefString(key: string, value: string): boolean {
    try {
      Services.prefs.setStringPref(key, value);
      return true;
    } catch (e) {
      console.error(`Failed to set experiment pref "${key}": ${String(e)}`);
      return false;
    }
  }

  private clearPref(key: string): boolean {
    try {
      if (Services.prefs.prefHasUserValue(key)) {
        Services.prefs.clearUserPref(key);
      }
      return true;
    } catch (e) {
      console.error(`Failed to clear experiment pref "${key}": ${String(e)}`);
      return false;
    }
  }

  private loadAssignmentsFromPrefs(): Record<string, Assignment> {
    try {
      const raw = this.getPrefString(ASSIGNMENTS_PREF, null);
      if (!raw) return {};
      return JSON.parse(raw) as Record<string, Assignment>;
    } catch (e) {
      console.error("Failed to parse experiments assignments: " + String(e));
      return {};
    }
  }

  private saveAssignmentsToPrefs(): void {
    try {
      this.setPrefString(ASSIGNMENTS_PREF, JSON.stringify(this.assignments));
    } catch (e) {
      console.error("Failed to save experiments assignments: " + String(e));
    }
  }

  private loadDisabledExperiments(): Set<string> {
    try {
      const raw = this.getPrefString(DISABLED_EXPERIMENTS_PREF, null);
      if (!raw) return new Set();
      const arr = JSON.parse(raw) as string[];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (e) {
      console.error("Failed to parse disabled experiments: " + String(e));
      return new Set();
    }
  }

  private saveDisabledExperiments(): void {
    try {
      const arr = Array.from(this.disabledExperiments);
      this.setPrefString(DISABLED_EXPERIMENTS_PREF, JSON.stringify(arr));
    } catch (e) {
      console.error("Failed to save disabled experiments: " + String(e));
    }
  }

  private loadForceEnrolledExperiments(): Set<string> {
    try {
      const raw = this.getPrefString(FORCE_ENROLLED_EXPERIMENTS_PREF, null);
      if (!raw) return new Set();
      const arr = JSON.parse(raw) as string[];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (e) {
      console.error("Failed to parse force-enrolled experiments: " + String(e));
      return new Set();
    }
  }

  private saveForceEnrolledExperiments(): void {
    try {
      const arr = Array.from(this.forceEnrolledExperiments);
      this.setPrefString(FORCE_ENROLLED_EXPERIMENTS_PREF, JSON.stringify(arr));
    } catch (e) {
      console.error("Failed to save force-enrolled experiments: " + String(e));
    }
  }

  private storageKeyForConfig(experimentId: string, variantId: string): string {
    return CONFIG_CACHE_PREFIX + experimentId + ":" + variantId;
  }

  private loadConfigFromPrefs(
    experimentId: string,
    variantId: string | null,
  ): unknown | null {
    try {
      if (!variantId) return null;
      const key = this.storageKeyForConfig(experimentId, variantId);
      const raw = this.getPrefString(key, null);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ConfigStore;
      return parsed.config || null;
    } catch (e) {
      console.error("Failed to load cached config: " + String(e));
      return null;
    }
  }

  private saveConfigToPrefs(
    experimentId: string,
    variantId: string | null,
    config: unknown,
  ): boolean {
    try {
      if (!variantId) return false;
      const key = this.storageKeyForConfig(experimentId, variantId);
      const store = { fetchedAt: new Date().toISOString(), config };
      this.setPrefString(key, JSON.stringify(store));
      return true;
    } catch (e) {
      console.error("Failed to save config to prefs: " + String(e));
      return false;
    }
  }

  private isExperimentActive(exp: Experiment): boolean {
    const now = this.now();
    const start = this.parseDateFlexible(exp.start);
    const end = this.parseDateFlexible(exp.end);
    if (start && now < start) return false;
    if (end && now >= end) return false;
    return true;
  }

  private chooseVariantForExperiment(
    exp: Experiment,
    installId: string,
  ): string | null {
    // Check user's participation policy preference
    const policy = this.getPrefString(PARTICIPATION_POLICY_PREF, "default");
    const variants = exp.variants || [];

    // Handle "never" policy: user opts out of all experiments
    if (policy === "never") {
      const control = variants.find((v: Variant) => v.id === "control");
      return control ? control.id : null;
    }

    // Handle "always" policy: always enroll if possible
    if (policy === "always") {
      // Skip rollout check and go straight to variant selection
      // Exclude "control" variant when policy is "always" to ensure user gets experimental features
      const experimentalVariants = variants.filter(
        (v: Variant) => v.id !== "control",
      );

      // If no experimental variants available, fall back to control
      if (experimentalVariants.length === 0) {
        const control = variants.find((v) => v.id === "control");
        return control ? control.id : null;
      }

      const totalWeight = experimentalVariants.reduce(
        (s: number, v: Variant) =>
          s + (typeof v.weight === "number" ? Math.max(0, v.weight) : 1),
        0,
      );
      if (!totalWeight) {
        // If all weights are 0, return first experimental variant
        return experimentalVariants[0].id;
      }
      const salt = exp.salt || exp.id || "";
      const pickHash = this.fnv1a32Hash(installId + "::" + salt + ":variant");
      let r = pickHash % totalWeight;
      for (const v of experimentalVariants) {
        const w = typeof v.weight === "number" ? Math.max(0, v.weight) : 1;
        if (r < w) return v.id;
        r -= w;
      }
      return experimentalVariants[0].id;
    }

    // Check if this experiment is force-enrolled (overrides default rollout behavior)
    const isForceEnrolled = this.forceEnrolledExperiments.has(exp.id);
    if (isForceEnrolled) {
      // Force-enrolled experiments behave like "always" policy for this specific experiment
      const experimentalVariants = variants.filter(
        (v: Variant) => v.id !== "control",
      );

      if (experimentalVariants.length === 0) {
        const control = variants.find((v) => v.id === "control");
        return control ? control.id : null;
      }

      const totalWeight = experimentalVariants.reduce(
        (s: number, v: Variant) =>
          s + (typeof v.weight === "number" ? Math.max(0, v.weight) : 1),
        0,
      );
      if (!totalWeight) {
        return experimentalVariants[0].id;
      }
      const salt = exp.salt || exp.id || "";
      const pickHash = this.fnv1a32Hash(installId + "::" + salt + ":variant");
      let r = pickHash % totalWeight;
      for (const v of experimentalVariants) {
        const w = typeof v.weight === "number" ? Math.max(0, v.weight) : 1;
        if (r < w) return v.id;
        r -= w;
      }
      return experimentalVariants[0].id;
    }

    // Default policy: follow rollout percentage
    const salt = exp.salt || exp.id || "";
    const userPercent = this.percentFromHash(installId + "::" + salt);
    const rollout = typeof exp.rollout === "number"
      ? Math.max(0, Math.min(100, exp.rollout))
      : 100;

    if (userPercent >= rollout) {
      const control = variants.find((v: Variant) => v.id === "control");
      // For users not included in the rollout, return "control" if it exists,
      // otherwise return null to indicate they should not participate in the
      // experiment at all. This prevents accidentally enrolling excluded users
      // into an experimental variant if "control" is not defined.
      return control ? control.id : null;
    }
    // Treat missing weights as equal shares among unspecified variants by
    // using a default weight of 1. This avoids excluding variants that omit
    // the `weight` field while preserving explicit weights when provided.
    // Ensure weights are non-negative to prevent unexpected behavior.
    const totalWeight = variants.reduce(
      (s: number, v: Variant) =>
        s + (typeof v.weight === "number" ? Math.max(0, v.weight) : 1),
      0,
    );
    // If all weights are 0, treat it like users outside the rollout:
    // assign to "control" if it exists, otherwise return null.
    if (!totalWeight) {
      const control = variants.find((v) => v.id === "control");
      return control ? control.id : null;
    }
    const pickHash = this.fnv1a32Hash(installId + "::" + salt + ":variant");
    let r = pickHash % totalWeight;
    console.log(
      `[Experiments] ${exp.id}: totalWeight=${totalWeight}, pickHash=${pickHash}, r=${r}`,
    );
    for (const v of variants) {
      const w = typeof v.weight === "number" ? Math.max(0, v.weight) : 1;
      console.log(
        `[Experiments] ${exp.id}: checking variant ${v.id}, weight=${w}, r=${r}`,
      );
      if (r < w) {
        console.log(`[Experiments] ${exp.id}: selected variant ${v.id}`);
        return v.id;
      }
      r -= w;
    }
    const fallback = variants.length ? variants[0].id : null;
    console.log(`[Experiments] ${exp.id}: fallback to ${fallback}`);
    return fallback;
  }

  private resolveConfigUrl(
    baseExperimentsUrl: string,
    configUrl: string,
  ): string | null {
    if (!configUrl) return null;
    try {
      const u = new URL(configUrl);
      return u.toString();
    } catch {
      try {
        const base = new URL(baseExperimentsUrl);
        if (configUrl.startsWith("/")) return base.origin + configUrl;
        const basePath = base.pathname.replace(/\/[^/]*$/, "/");
        return base.origin + basePath + configUrl;
      } catch {
        return null;
      }
    }
  }

  private async fetchJsonWithTimeout(
    url: string,
    timeoutMs = 5000,
  ): Promise<unknown> {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      return j as unknown;
    } finally {
      clearTimeout(id);
    }
  }

  private async fetchAndCacheConfig(
    experimentId: string,
    variantId: string | null,
    configUrl: string | null,
  ): Promise<unknown | null> {
    if (!configUrl) return null;
    try {
      const cached = this.loadConfigFromPrefs(experimentId, variantId);
      if (cached) return cached;
      const url = this.resolveConfigUrl(
        this.experimentsUrl as string,
        configUrl,
      );
      if (!url) throw new Error("Invalid configUrl");
      // Use the timeout-aware helper so a slow/unresponsive config endpoint
      // doesn't hang startup. fetchJsonWithTimeout already applies a
      // no-store cache policy and a timeout.
      const config = await this.fetchJsonWithTimeout(url);
      this.saveConfigToPrefs(experimentId, variantId, config as unknown);
      return config as unknown;
    } catch (e) {
      console.error(
        `Failed to fetch config for ${experimentId}/${variantId}: ${String(e)}`,
      );
      return null;
    }
  }

  // Public API
  get initializing(): boolean {
    return this.#initializations > 0;
  }

  private isStateReady(): boolean {
    return this.manifestAvailable && !this.initializing &&
      this.getPrefString(PARTICIPATION_POLICY_PREF, "default") ===
        this.getPrefString(LAST_POLICY_PREF, null);
  }

  /** Runtime consumers refresh after committed changes, not intermediate pref writes. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Fill an assignment skipped before start, using the fetched manifest only. */
  ensureActiveAssignment(experimentId: string): boolean {
    const experiment = this.getExperimentById(experimentId);
    if (
      !this.isStateReady() || !this.installId ||
      !experiment || !this.isExperimentActive(experiment) ||
      this.disabledExperiments.has(experimentId) ||
      this.assignments[experimentId]
    ) {
      return false;
    }
    this.assignments[experimentId] = {
      installId: this.installId,
      variantId: this.chooseVariantForExperiment(experiment, this.installId),
      assignedAt: this.now().toISOString(),
    };
    this.saveAssignmentsToPrefs();
    this.notifyListeners();
    return true;
  }

  private notifyListeners(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        console.error("[Experiments] State listener failed", error);
      }
    }
  }

  async init(
    options: { installId?: string; timeoutMs?: number } = {},
  ): Promise<this> {
    this.#initializations++;
    this.notifyListeners();
    try {
      return await this.initialize(options);
    } finally {
      this.#initializations--;
      this.notifyListeners();
    }
  }

  private async initialize(
    options: { installId?: string; timeoutMs?: number },
  ): Promise<this> {
    this.manifestAvailable = false;
    const prefUrl = this.getPrefString(MANIFEST_URL_PREF, null);
    this.experimentsUrl = prefUrl || DEFAULT_EXPERIMENTS_URL;
    this.installId = options.installId ||
      this.getPrefString(INSTALLID_PREF, null) || null;
    if (!this.installId) {
      const gen = Math.floor(Math.random() * 1e9) + "-" + Date.now();
      this.installId = gen;
      try {
        this.setPrefString(INSTALLID_PREF, this.installId);
      } catch (e) {
        console.error("Could not persist installId: " + String(e));
      }
    }
    this.assignments = this.loadAssignmentsFromPrefs();
    this.disabledExperiments = this.loadDisabledExperiments();
    this.forceEnrolledExperiments = this.loadForceEnrolledExperiments();

    if (
      this.experimentsUrl === DEFAULT_EXPERIMENTS_URL &&
      nonLocalConnectionsDisabled()
    ) {
      return this;
    }

    const timeoutMs = options.timeoutMs || 5000;
    try {
      const data = await this.fetchJsonWithTimeout(
        this.experimentsUrl as string,
        timeoutMs,
      );
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const obj = data as { experiments?: unknown };
        if (Array.isArray(obj.experiments)) {
          // Filter to ensure each item is a valid Experiment object with at least an id
          this.experiments = (obj.experiments as unknown[]).filter(
            (exp): exp is Experiment =>
              typeof exp === "object" &&
              exp !== null &&
              typeof (exp as Record<string, unknown>).id === "string",
          );
          this.manifestAvailable = true;
        } else {
          this.experiments = [];
        }
      } else {
        this.experiments = [];
      }
    } catch (e) {
      console.error(
        "Failed to fetch experiments.json, using cached assignments if present: " +
          String(e),
      );
      return this;
    }

    if (!this.manifestAvailable) {
      console.error("Invalid experiments.json; using cached assignments");
      return this;
    }

    const now = this.now();
    let changed = false;
    let disabledChanged = false;

    // A successfully fetched manifest is authoritative. Do not revive removed
    // experiments from cached assignments during a later offline startup.
    const manifestIds = new Set(this.experiments.map((exp) => exp.id));
    for (const experimentId of Object.keys(this.assignments)) {
      if (manifestIds.has(experimentId)) continue;
      delete this.assignments[experimentId];
      changed = true;
    }

    // Check if participation policy has changed
    const currentPolicy = this.getPrefString(
      PARTICIPATION_POLICY_PREF,
      "default",
    );
    const lastPolicy = this.getPrefString(LAST_POLICY_PREF, null);
    const policyChanged = lastPolicy !== null && currentPolicy !== lastPolicy;

    // If policy changed, save the new policy
    if (policyChanged || lastPolicy === null) {
      this.setPrefString(LAST_POLICY_PREF, currentPolicy as string);
    }

    // Clean up disabled experiments list: remove experiments that are no longer active
    for (const disabledId of Array.from(this.disabledExperiments)) {
      const exp = this.experiments.find((e: Experiment) => e.id === disabledId);
      // If experiment doesn't exist in manifest or is no longer active, remove from disabled list
      if (!exp || !this.isExperimentActive(exp)) {
        this.disabledExperiments.delete(disabledId);
        disabledChanged = true;
      }
    }

    if (disabledChanged) {
      this.saveDisabledExperiments();
    }

    for (const exp of this.experiments) {
      // Skip experiments that user has explicitly disabled
      if (this.disabledExperiments.has(exp.id)) {
        continue;
      }

      if (!this.isExperimentActive(exp)) {
        if (this.assignments[exp.id]) {
          delete this.assignments[exp.id];
          changed = true;
        }
        continue;
      }
      const prev = this.assignments[exp.id];
      // Reassign if:
      // 1. No previous assignment, OR
      // 2. InstallId changed, OR
      // 3. Participation policy changed (need to recalculate all variants)
      const shouldReassign = !prev || prev.installId !== this.installId ||
        policyChanged;

      if (!shouldReassign) continue;

      const variantId = this.chooseVariantForExperiment(
        exp,
        this.installId as string,
      );
      this.assignments[exp.id] = {
        installId: this.installId,
        variantId,
        assignedAt: now.toISOString(),
      };
      changed = true;
    }

    if (changed) this.saveAssignmentsToPrefs();

    for (const exp of this.experiments) {
      const a = this.assignments[exp.id];
      if (!a) continue;
      const variant = (exp.variants || []).find(
        (v: Variant) => v.id === a.variantId,
      );
      if (variant && variant.configUrl) {
        this.fetchAndCacheConfig(exp.id, variant.id, variant.configUrl)
          .then((cfg) => {
            if (cfg) this.configs[exp.id] = cfg;
          })
          .catch((e) => {
            // This is defensive, as fetchAndCacheConfig handles its own errors.
            console.error(
              `Unexpected error pre-fetching config for ${exp.id}: ${
                String(e)
              }`,
            );
          });
      }
    }
    return this;
  }

  getVariant(experimentId: string): string | null {
    const a = this.assignments[experimentId];
    if (!a) return null;
    return a.variantId;
  }

  async getConfig(experimentId: string): Promise<unknown | null> {
    if (this.configs[experimentId]) return this.configs[experimentId];
    const a = this.assignments[experimentId];
    if (!a) return null;
    const exp = (this.experiments || []).find(
      (e: Experiment) => e.id === experimentId,
    );
    if (!exp) return null;
    const variant = (exp.variants || []).find(
      (v: Variant) => v.id === a.variantId,
    );
    if (!variant) return null;
    if (!variant.configUrl) return null;
    const cfg = await this.fetchAndCacheConfig(
      experimentId,
      variant.id,
      variant.configUrl,
    );
    if (cfg) this.configs[experimentId] = cfg;
    return cfg;
  }

  // --- convenience getters for tests / inspection ---
  /** Return the experiment object by id, or null */
  getExperimentById(experimentId: string): Experiment | null {
    return (
      (this.experiments || []).find((e: Experiment) => e.id === experimentId) ||
      null
    );
  }

  /** Return the Variant object by id. If variantId omitted, use current assignment. */
  getVariantById(
    experimentId: string,
    variantId?: string | null,
  ): Variant | null {
    const exp = this.getExperimentById(experimentId);
    if (!exp) return null;
    const vid = variantId ||
      (this.assignments[experimentId] &&
        this.assignments[experimentId].variantId) ||
      null;
    if (!vid) return null;
    return (exp.variants || []).find((v: Variant) => v.id === vid) || null;
  }

  /** Return stored assignment for an experiment (or null) */
  getAssignment(experimentId: string): Assignment | null {
    return this.assignments[experimentId] || null;
  }

  /** Read an assignment even before init() loads profile-backed state. */
  getCachedEnrollment(experimentId: string): {
    variantId: string | null;
    disabled: boolean;
    optedOut: boolean;
  } {
    const assignment = this.getAssignment(experimentId) ??
      this.loadAssignmentsFromPrefs()[experimentId];
    return {
      variantId: assignment?.variantId ?? null,
      disabled: this.disabledExperiments.has(experimentId) ||
        this.loadDisabledExperiments().has(experimentId),
      optedOut: this.getPrefString(PARTICIPATION_POLICY_PREF, "default") ===
        "never",
    };
  }

  /** Return cached config from prefs. Does not perform network fetch. */
  getCachedConfig(
    experimentId: string,
    variantId?: string | null,
  ): unknown | null {
    const vid = variantId ||
      (this.assignments[experimentId] &&
        this.assignments[experimentId].variantId) ||
      null;
    if (!vid) return null;
    return this.loadConfigFromPrefs(experimentId, vid);
  }

  getAllAssignments(): Record<string, Assignment> {
    return Object.assign({}, this.assignments);
  }

  clearCache(): { success: boolean; errors?: string[] } {
    const errors: string[] = [];
    try {
      // Attempt to clear prefs and collect any failures rather than throwing.
      if (!this.clearPref(ASSIGNMENTS_PREF)) errors.push(ASSIGNMENTS_PREF);
      if (!this.clearPref(DISABLED_EXPERIMENTS_PREF)) {
        errors.push(DISABLED_EXPERIMENTS_PREF);
      }
      if (!this.clearPref(FORCE_ENROLLED_EXPERIMENTS_PREF)) {
        errors.push(FORCE_ENROLLED_EXPERIMENTS_PREF);
      }
      if (!this.clearPref(LAST_POLICY_PREF)) errors.push(LAST_POLICY_PREF);
      // Clear all cached configuration preferences
      const configPrefs = Services.prefs.getChildList(CONFIG_CACHE_PREFIX);
      for (const prefName of configPrefs) {
        if (!this.clearPref(prefName)) errors.push(prefName);
      }
      // Also clear in-memory state
      this.assignments = {};
      this.configs = {};
      this.disabledExperiments.clear();
      this.forceEnrolledExperiments.clear();

      if (errors.length) {
        console.error(`Some prefs failed to clear: ${errors.join(", ")}`);
        return { success: false, errors };
      }
      return { success: true };
    } catch (e) {
      console.error(`Failed to clear experiments cache: ${String(e)}`);
      return { success: false, errors: [String(e)] };
    } finally {
      this.notifyListeners();
    }
  }

  /**
   * Get all active experiments (excluding control variants)
   * Returns array of experiments the user is actively participating in
   * Includes disabled experiments with a disabled flag
   */
  getActiveExperiments(): Array<{
    id: string;
    name: string | undefined;
    description: string | undefined;
    variantId: string;
    variantName: string;
    assignedAt: string | null;
    experimentData: Experiment;
    disabled: boolean;
  }> {
    const activeExperiments = [];

    for (const [experimentId, assignment] of Object.entries(this.assignments)) {
      // Skip if no variant assigned or if the variant is 'control'
      if (!assignment.variantId || assignment.variantId === "control") {
        continue;
      }

      const experiment = this.getExperimentById(experimentId);
      if (!experiment) {
        continue;
      }

      const variant = this.getVariantById(experimentId, assignment.variantId);
      const isDisabled = this.disabledExperiments.has(experimentId);

      activeExperiments.push({
        id: experimentId,
        name: experiment.name,
        description: experiment.description,
        variantId: assignment.variantId,
        variantName: variant?.id || assignment.variantId,
        assignedAt: assignment.assignedAt || null,
        experimentData: experiment,
        disabled: isDisabled,
      });
    }

    return activeExperiments;
  }

  /**
   * Disable an experiment by adding it to the disabled list
   * This prevents the experiment from being reassigned in future init() calls
   * The assignment is kept so it can be displayed as disabled in the UI
   * @param experimentId The experiment ID to disable
   * @returns Object with success status and optional error message
   */
  disableExperiment(experimentId: string): {
    success: boolean;
    error?: string;
  } {
    try {
      const experiment = this.getExperimentById(experimentId);
      if (!experiment) {
        return { success: false, error: "Experiment not found" };
      }

      // Add to disabled experiments list
      this.disabledExperiments.add(experimentId);
      this.saveDisabledExperiments();

      // Keep the assignment for UI display (don't delete it)
      // This allows the UI to show the experiment as disabled/grayed out
      this.notifyListeners();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }

  /**
   * Re-enable a previously disabled experiment
   * @param experimentId The experiment ID to re-enable
   * @returns Object with success status and optional error message
   */
  enableExperiment(experimentId: string): { success: boolean; error?: string } {
    try {
      // A disabled assignment can predate a policy change. Recalculate only
      // the requested experiment before publishing its enabled state.
      if (this.disabledExperiments.has(experimentId)) {
        const experiment = this.getExperimentById(experimentId);
        if (
          this.isStateReady() && this.installId && experiment
        ) {
          this.assignments[experimentId] = {
            installId: this.installId,
            variantId: this.chooseVariantForExperiment(
              experiment,
              this.installId,
            ),
            assignedAt: this.now().toISOString(),
          };
        } else {
          // A later successful init must not reuse an unverifiable assignment.
          delete this.assignments[experimentId];
        }
        this.saveAssignmentsToPrefs();
      }
      // Remove from disabled list
      this.disabledExperiments.delete(experimentId);
      this.saveDisabledExperiments();
      this.notifyListeners();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }

  /**
   * Get all available experiments with their enrollment status
   * This includes experiments where the user is outside the rollout range
   * @returns Array of all experiments with status information
   */
  getAllExperiments(): Array<{
    id: string;
    name: string | undefined;
    description: string | undefined;
    rollout: number;
    start: string | undefined;
    end: string | undefined;
    isActive: boolean;
    isReady: boolean;
    enrollmentStatus:
      | "enrolled"
      | "not_in_rollout"
      | "force_enrolled"
      | "disabled"
      | "control";
    currentVariantId: string | null;
    experimentData: Experiment;
  }> {
    const results = [];
    const isReady = this.isStateReady();

    for (const exp of this.experiments) {
      const isActive = this.isExperimentActive(exp);
      const assignment = this.assignments[exp.id];
      const isDisabled = this.disabledExperiments.has(exp.id);
      const isForceEnrolled = this.forceEnrolledExperiments.has(exp.id);
      const currentVariantId = assignment?.variantId || null;

      let enrollmentStatus:
        | "enrolled"
        | "not_in_rollout"
        | "force_enrolled"
        | "disabled"
        | "control";

      if (isDisabled) {
        enrollmentStatus = "disabled";
      } else if (isForceEnrolled) {
        enrollmentStatus = "force_enrolled";
      } else if (currentVariantId === "control") {
        enrollmentStatus = "control";
      } else if (currentVariantId && currentVariantId !== "control") {
        enrollmentStatus = "enrolled";
      } else {
        enrollmentStatus = "not_in_rollout";
      }

      results.push({
        id: exp.id,
        name: exp.name,
        description: exp.description,
        rollout: typeof exp.rollout === "number" ? exp.rollout : 100,
        start: exp.start,
        end: exp.end,
        isActive,
        isReady,
        enrollmentStatus,
        currentVariantId,
        experimentData: exp,
      });
    }

    return results;
  }

  /**
   * Force-enroll in an experiment, overriding rollout settings
   * @param experimentId The experiment ID to force-enroll in
   * @returns Object with success status and optional error message
   */
  forceEnrollExperiment(experimentId: string): {
    success: boolean;
    error?: string;
  } {
    try {
      const experiment = this.getExperimentById(experimentId);
      if (!experiment) {
        return { success: false, error: "Experiment not found" };
      }

      // Add to force-enrolled list
      this.forceEnrolledExperiments.add(experimentId);
      this.saveForceEnrolledExperiments();

      // Remove from disabled list if it was disabled
      if (this.disabledExperiments.has(experimentId)) {
        this.disabledExperiments.delete(experimentId);
        this.saveDisabledExperiments();
      }

      // Recalculate assignment for this experiment
      const variantId = this.chooseVariantForExperiment(
        experiment,
        this.installId as string,
      );
      this.assignments[experimentId] = {
        installId: this.installId,
        variantId,
        assignedAt: new Date().toISOString(),
      };
      this.saveAssignmentsToPrefs();
      this.notifyListeners();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }

  /**
   * Remove force-enrollment from an experiment, returning to normal rollout behavior
   * @param experimentId The experiment ID to remove force-enrollment from
   * @returns Object with success status and optional error message
   */
  removeForceEnrollment(experimentId: string): {
    success: boolean;
    error?: string;
  } {
    try {
      // Remove from force-enrolled list
      this.forceEnrolledExperiments.delete(experimentId);
      this.saveForceEnrolledExperiments();

      // Recalculate assignment based on normal rollout
      const experiment = this.getExperimentById(experimentId);
      if (experiment && this.installId) {
        const variantId = this.chooseVariantForExperiment(
          experiment,
          this.installId,
        );
        this.assignments[experimentId] = {
          installId: this.installId,
          variantId,
          assignedAt: new Date().toISOString(),
        };
        this.saveAssignmentsToPrefs();
      }
      this.notifyListeners();
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  }
}

export const Experiments = ExperimentsClient.getInstance();
export default Experiments;
