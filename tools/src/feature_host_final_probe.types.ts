// SPDX-License-Identifier: MPL-2.0

// Only the bridge used by the two chrome-context Marionette scripts.
type Process = {
  remoteType: string;
  canSend: boolean;
  osPid: number;
  childID: number;
  getExistingActor(name: string): { sendQuery(name: string): Promise<unknown> };
};
export type ProcessObserver = (subject: {
  QueryInterface(id: unknown): Process;
}) => void;
export interface ProbeWindow {
  gBrowserInit?: { delayedStartupFinished: boolean };
  gBrowser?: object;
  document: { querySelector(selector: string): unknown };
  AbortController: typeof AbortController;
  setTimeout(callback: () => void, ms: number): unknown;
}

export interface GateTab {
  readonly isConnected: boolean;
  readonly closing?: boolean;
  readonly ownerDocument: ProbeWindow["document"];
  readonly userContextId: number;
  hasAttribute(name: string): boolean;
  readonly linkedBrowser: {
    readonly currentURI: { spec: string };
    readonly frameLoader: unknown;
    readonly webProgress: { isLoadingDocument: boolean };
    hasAttribute(name: string): boolean;
  };
}

export interface GateWindow extends ProbeWindow {
  delayedStartupPromise: Promise<void>;
  gBrowser: {
    tabs: readonly GateTab[];
    tabContainer: EventTarget;
    addTrustedTab(url: string, options: { inBackground: boolean }): GateTab;
    removeTab(tab: GateTab, options: { animate: boolean }): void;
  };
  SessionStore: {
    promiseInitialized: Promise<void>;
    promiseAllWindowsRestored: Promise<void>;
    getInternalObjectState(tab: GateTab): unknown;
    getCustomTabValue(tab: GateTab, key: string): string;
    getTabState(tab: GateTab): string;
  };
}

export interface ProbePlatform {
  ChromeUtils: {
    // Like Gecko's dynamic importESModule, the exports depend on the URI.
    // deno-lint-ignore no-explicit-any
    importESModule(uri: string): Record<string, any>;
    getAllDOMProcesses(): Process[];
  };
  Services: {
    appinfo: {
      version: string;
      appBuildID: string;
      platformBuildID: string;
      processID: number;
    };
    wm: {
      getMostRecentWindow(type: string): ProbeWindow;
      getEnumerator(type: string): {
        hasMoreElements(): boolean;
        getNext(): ProbeWindow;
      };
    };
    tm: { dispatchToMainThread(callback: () => void): void };
    prefs: {
      prefHasUserValue(name: string): boolean;
      getStringPref(name: string, fallback?: string): string;
      setStringPref(name: string, value: string): void;
      getBoolPref(name: string, fallback?: boolean): boolean;
      getIntPref(name: string): number;
      getDefaultBranch(
        prefix: string,
      ): Pick<ProbePlatform["Services"]["prefs"], "getStringPref">;
    };
    obs: {
      addObserver(fn: ProcessObserver, topic: string): void;
      removeObserver(fn: ProcessObserver, topic: string): void;
    };
  };
  Components: {
    utils: { isESModuleLoaded(uri: string): boolean };
    interfaces: { nsIDOMProcessParent: unknown };
  };
  IOUtils: { exists(path: string): Promise<boolean> };
  PathUtils: { join(...parts: string[]): string; profileDir: string };
}

export interface GateCounts {
  evaluations: number;
  launches: number;
  publications: number;
}

export interface GateContext extends ProbePlatform {
  win: ProbeWindow;
  root: string;
  check(ok: unknown, label: string): void;
  wait(label: string, predicate: () => unknown): Promise<void>;
  m0PayloadEvaluationsForTests(): number;
  production: boolean;
  checkAcquisition?(mode: string, counts: GateCounts): Promise<void>;
}

export interface GatePolicy {
  id: string;
  version?: string;
  expected?: string;
  digest: string;
  isolated: RegExp;
  value?: unknown;
  observe?(win: ProbeWindow, receive: (value: unknown) => void): () => void;
  hosted(win: ProbeWindow): boolean;
  open(): Promise<{ diagnostics: { selectedDigest: string } }>;
  denial: string;
}
