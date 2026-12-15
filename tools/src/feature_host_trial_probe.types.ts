// SPDX-License-Identifier: MPL-2.0

import type {
  ProbePlatform,
  ProbeWindow,
} from "./feature_host_final_probe.types.ts";

export interface TrialRequest {
  bundledTest?: boolean;
  tabIdentity?: boolean;
  workspaceMoves?: boolean;
  liveWorkspaces?: boolean;
  findbarLayout?: boolean;
  restartUpdate?: boolean;
  stallFindbar?: boolean;
  boot: string;
  pid: number;
  profile: string;
  buildID2: string;
  buildID: string;
  version: string;
  floorpVersion: string;
}

export type TrialPlatform = ProbePlatform & {
  Services: {
    dirsvc: {
      get(key: "ProfD", iface: unknown): { append(path: string): void };
    };
    io: {
      getProtocolHandler(protocol: "resource"): {
        QueryInterface(iface: unknown): {
          setSubstitution(name: string, uri: unknown): void;
        };
      };
      newFileURI(file: unknown): unknown;
    };
  };
  Components: {
    interfaces: {
      nsIFile: unknown;
      nsIResProtocolHandler: unknown;
      nsIPropertyBag2: unknown;
    };
  };
  IOUtils: {
    readUTF8(path: string, options: { decompress: boolean }): Promise<string>;
  };
  ChromeUtils: {
    registerProcessActor(name: string, config: {
      remoteTypes: string[];
      safeForUntrustedWebProcess: boolean;
      child: { esModuleURI: string };
    }): void;
    unregisterProcessActor(name: string): void;
    requestProcInfo(): Promise<{
      pid: number;
      children: {
        childID: number;
        cpuTime: number;
        pid: number;
        type: string;
        origin: string;
        windows: unknown[];
      }[];
    }>;
  };
};

type TrialFindbar = {
  open(mode: number): void;
  FIND_NORMAL: number;
  hidden: boolean;
  isConnected: boolean;
  getBoundingClientRect(): DOMRect;
};

type TrialTab = {
  hidden: boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  linkedBrowser: { currentURI: { spec: string } };
};

export type TrialWindow = ProbeWindow & EventTarget & {
  workspacesFuncs?: {
    ownsTabVisibility(): boolean;
    getSelectedWorkspaceID(): string;
    isWorkspaceID(id: string): boolean;
    changeWorkspace(id: string): void;
  };
  Event: typeof Event;
  document: {
    querySelectorAll(selector: string): ArrayLike<unknown>;
    getElementById(id: string):
      | (EventTarget & {
        isConnected: boolean;
        parentNode: EventTarget | null;
        querySelector(selector: string): EventTarget | null;
        hasAttribute(name: string): boolean;
        doCommand(): void;
      })
      | null;
  };
  OpenBrowserWindow(options?: { private: boolean }): TrialWindow;
  closed: boolean;
  close(): void;
  performance: Pick<Performance, "now" | "getEntriesByName">;
  gBrowser: {
    tabContainer: EventTarget;
    getFindBar(): Promise<TrialFindbar>;
    getCachedFindBar(): TrialFindbar | null;
    selectedBrowser: { getBoundingClientRect(): DOMRect };
    tabs: ArrayLike<TrialTab>;
    selectedTab: TrialTab;
    addTrustedTab(url: string): TrialTab;
  };
  SessionStore: {
    promiseAllWindowsRestored: Promise<void>;
    getBrowserState(): string;
    getTabState(tab: TrialTab): string;
    setWindowState(win: TrialWindow, state: string, overwrite: boolean): void;
    setCustomTabValue(tab: TrialTab, key: string, value: string): void;
    getCustomTabValue(tab: TrialTab, key: string): string;
    getInternalObjectState(tab: TrialTab): object | undefined;
    setCustomWindowValue(win: TrialWindow, key: string, value: string): void;
    getCustomWindowValue(win: TrialWindow, key: string): string;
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
