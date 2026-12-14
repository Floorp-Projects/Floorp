// SPDX-License-Identifier: MPL-2.0

import type {
  ProbePlatform,
  ProbeWindow,
} from "./feature_host_final_probe.types.ts";

export interface TrialRequest {
  boot: string;
  pid: number;
  profile: string;
  buildID2: string;
  buildID: string;
  version: string;
  floorpVersion: string;
}

export type TrialPlatform = ProbePlatform & {
  IOUtils: {
    readUTF8(path: string, options: { decompress: boolean }): Promise<string>;
  };
  ChromeUtils: {
    requestProcInfo(): Promise<{
      pid: number;
      children: {
        childID: number;
        pid: number;
        type: string;
        origin: string;
        windows: unknown[];
      }[];
    }>;
  };
};

type TrialTab = {
  hidden: boolean;
  linkedBrowser: { currentURI: { spec: string } };
};

export type TrialWindow = ProbeWindow & EventTarget & {
  OpenBrowserWindow(options?: { private: boolean }): TrialWindow;
  closed: boolean;
  close(): void;
  performance: { now(): number };
  gBrowser: {
    tabs: ArrayLike<TrialTab>;
    selectedTab: TrialTab;
    addTrustedTab(url: string): TrialTab;
  };
  SessionStore: {
    promiseAllWindowsRestored: Promise<void>;
    getBrowserState(): string;
    setWindowState(win: TrialWindow, state: string, overwrite: boolean): void;
    setCustomTabValue(tab: TrialTab, key: string, value: string): void;
    getCustomTabValue(tab: TrialTab, key: string): string;
  };
};

export type TrialSample = {
  id: string;
  version: string;
  pid: number;
  childID: number;
};

export type TrialOwnership = {
  phase: string;
  id: string;
  observers: boolean;
  windows: number;
  tracked: number;
  resources: number;
  childScopes: number;
  pendingTasks: number;
  taskFailures: number;
  pendingStartup: number;
  readyWaiters: number;
  admissionTasks: number;
  pendingDetaches: number;
  cleanupFailures: number;
};
