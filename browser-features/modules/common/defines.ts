// SPDX-License-Identifier: MPL-2.0
import type { Experiment } from "../modules/experiments/types.ts";
import type { AppLifecycleSettings } from "#libs/pwa/appLifecycleTypes.ts";
import type { ContextMenuCatalogSnapshot } from "#features-chrome/common/context-menu/types.ts";
import type { FirefoxSettingsSearchEntry } from "./firefox-settings-search/types.ts";

export interface PrefGetParams {
  prefName: string;
  prefType: "string" | "boolean" | "number";
}

export interface PrefSetParams {
  prefName: string;
  prefType: "string" | "boolean" | "number";
  prefValue: string | boolean | number;
}

export interface PrefCompareAndSetResult<T> {
  updated: boolean;
  currentValue: T | null;
  typeMismatch?: boolean;
}

export interface PrefReadResult<T> {
  value: T | null;
  typeMismatch: boolean;
}

export interface ActiveExperiment {
  id: string;
  variantId: string;
  variantName: string;
  assignedAt: string | null;
  experimentData: Experiment;
  disabled: boolean;
}

export interface AvailableExperiment {
  /** The fetched snapshot reflects completed initialization and current policy. */
  isReady?: boolean;
  id: string;
  name: string | undefined;
  description: string | undefined;
  rollout: number;
  start: string | undefined;
  end: string | undefined;
  isActive: boolean;
  enrollmentStatus:
    | "enrolled"
    | "not_in_rollout"
    | "force_enrolled"
    | "disabled"
    | "control";
  currentVariantId: string | null;
  experimentData: Experiment;
}

export interface NRSettingsParentFunctions {
  getWebAppLifecycleSettings(): Promise<AppLifecycleSettings>;
  /**
   * Returns localized Firefox settings entries for Floorp Hub search.
   *
   * @returns Firefox settings entries visible in the current browser runtime.
   */
  getFirefoxSettingsSearchCatalog(): Promise<FirefoxSettingsSearchEntry[]>;
  /**
   * Opens a Firefox preferences pane, optionally focusing a settings group.
   *
   * @param paneId Firefox preferences pane identifier.
   * @param groupId Optional Firefox preferences group identifier.
   * @returns Whether a valid preferences target was opened.
   */
  openFirefoxSettings(paneId: string, groupId?: string): Promise<boolean>;
  getBoolPref(prefName: string): Promise<boolean | null>;
  getIntPref(prefName: string): Promise<number | null>;
  getStringPref(prefName: string): Promise<string | null>;
  setBoolPref(prefName: string, prefValue: boolean): Promise<void>;
  setIntPref(prefName: string, prefValue: number): Promise<void>;
  setStringPref(prefName: string, prefValue: string): Promise<void>;
}

export interface NRSettingsAtomicPreferenceFunctions {
  getBoolPrefState(
    prefName: string,
  ): Promise<PrefReadResult<boolean>>;
  getStringPrefState(
    prefName: string,
  ): Promise<PrefReadResult<string>>;
  compareAndSetBoolPref(
    prefName: string,
    expectedValue: boolean | null,
    prefValue: boolean,
  ): Promise<PrefCompareAndSetResult<boolean>>;
  compareAndSetStringPref(
    prefName: string,
    expectedValue: string | null,
    prefValue: string,
  ): Promise<PrefCompareAndSetResult<string>>;
}

export interface NRContextMenuSettingsFunctions {
  getContextMenuCatalog(): Promise<ContextMenuCatalogSnapshot>;
  getContextMenuCatalogRevision(): Promise<number>;
}

export interface NRExperimemmtParentFunctions {
  getActiveExperiments(): Promise<ActiveExperiment[]>;
  getAllExperiments(): Promise<AvailableExperiment[]>;
  disableExperiment(
    experimentId: string,
  ): Promise<{ success: boolean; error?: string }>;
  enableExperiment(
    experimentId: string,
  ): Promise<{ success: boolean; error?: string }>;
  forceEnrollExperiment(
    experimentId: string,
  ): Promise<{ success: boolean; error?: string }>;
  removeForceEnrollment(
    experimentId: string,
  ): Promise<{ success: boolean; error?: string }>;
  clearExperimentCache(): Promise<{ success: boolean; error?: string }>;
  reinitializeExperiments(): Promise<{ success: boolean; error?: string }>;
}
