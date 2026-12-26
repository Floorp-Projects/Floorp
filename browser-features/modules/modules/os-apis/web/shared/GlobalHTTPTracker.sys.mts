/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

const REDIRECT_SINK_CID = Components.ID(
  "{a4d7c2e1-9b3f-4c8a-8e6d-2f1b5a9c4e03}",
);
const REDIRECT_SINK_CONTRACT_ID = "@floorp/http-tracker-redirect-sink;1";
const PRUNE_INTERVAL_MS = 1000;

/**
 * Global HTTP request tracker to accurately monitor network idle state.
 * This tracker lives for the lifetime of the module and monitors all instances.
 * Shared between TabManagerServices and WebScraperServices.
 */
const GlobalHTTPTracker = {
  activeRequests: new Map<number, Set<nsIRequest>>(),
  // Redirected channel -> the channel replacing it.
  replacements: new WeakMap<nsIRequest, nsIRequest>(),
  // Replacement channel -> the redirected channel it replaced, so stopping a
  // replacement drops its finished predecessor chain in O(chain length).
  predecessors: new WeakMap<nsIRequest, nsIRequest>(),
  // Last full prune timestamp per browsing context to bound opening-burst work.
  lastPruneAt: new Map<number, number>(),
  _initialized: false,

  init() {
    if (this._initialized) return;
    this._initialized = true;
    try {
      Services.obs.addObserver(this, "http-on-opening-request");
      Services.obs.addObserver(this, "http-on-stop-request");
      Services.obs.addObserver(this, "browsing-context-discarded");
    } catch (e) {
      console.error("GlobalHTTPTracker: init failed:", e);
    }
    try {
      this.registerRedirectSink();
    } catch (e) {
      console.error("GlobalHTTPTracker: redirect sink failed:", e);
    }
  },

  // Gecko does not notify "http-on-opening-request" for the channel that
  // replaces a redirected one, so follow redirects with an event sink.
  registerRedirectSink() {
    const sink = {
      QueryInterface: ChromeUtils.generateQI(["nsIChannelEventSink"]),
      asyncOnChannelRedirect: (
        oldChannel: nsIChannel,
        newChannel: nsIChannel,
        _flags: number,
        callback: nsIAsyncVerifyRedirectCallback,
      ) => {
        try {
          this.trackRedirect(oldChannel, newChannel);
        } catch (e) {
          console.error("GlobalHTTPTracker: redirect tracking failed:", e);
        }
        callback.onRedirectVerifyCallback(Cr.NS_OK);
      },
    };
    const componentManager = Components.manager as unknown as {
      QueryInterface?: (iid: unknown) => nsIComponentRegistrar;
    };
    const registrar = componentManager.QueryInterface?.(
      Ci.nsIComponentRegistrar,
    );
    if (!registrar) {
      throw new Error("GlobalHTTPTracker: cannot access nsIComponentRegistrar");
    }
    if (!registrar.isCIDRegistered(REDIRECT_SINK_CID)) {
      registrar.registerFactory(
        REDIRECT_SINK_CID,
        "Floorp HTTP tracker redirect sink",
        REDIRECT_SINK_CONTRACT_ID,
        {
          // This runtime's nsIFactory.createInstance receives only the IID.
          createInstance: (iid: nsIID) =>
            // deno-lint-ignore no-explicit-any
            sink.QueryInterface(iid as any) as nsQIResult<nsIID>,
          // deno-lint-ignore no-explicit-any
        } as any,
      );
    }
    Services.catMan.addCategoryEntry(
      "net-channel-event-sinks",
      "floorp-http-tracker",
      REDIRECT_SINK_CONTRACT_ID,
      false,
      true,
    );
  },

  isRequestFinished(request: nsIRequest): boolean {
    try {
      const status = request.status;
      if (typeof status !== "number") return false;
      return !Components.isSuccessCode(status);
    } catch {
      return true;
    }
  },

  isRedirected(request: nsIRequest): boolean {
    try {
      return request.status === Cr.NS_BINDING_REDIRECTED;
    } catch {
      return false;
    }
  },

  trackRedirect(oldChannel: nsIChannel, newChannel: nsIChannel): void {
    const bcid = oldChannel.loadInfo?.browsingContextID;
    if (!bcid) return;
    const requests = this.activeRequests.get(bcid);
    if (!requests?.has(oldChannel)) return;
    // Other channels do not notify "http-on-stop-request".
    if (!(newChannel instanceof Ci.nsIHttpChannel)) return;

    // If an earlier redirect attempt for the same channel is superseded, drop
    // the stale replacement so it cannot linger as an active request.
    const previousReplacement = this.replacements.get(oldChannel);
    if (previousReplacement && previousReplacement !== newChannel) {
      this.replacements.delete(oldChannel);
      this.forget(requests, previousReplacement);
    }

    requests.add(newChannel);
    this.replacements.set(oldChannel, newChannel);
    this.predecessors.set(newChannel, oldChannel);
  },

  // Forget a channel that ended. If its redirect was vetoed, the replacement
  // never opens and so never notifies its end: forget that one too. Also walk
  // back finished redirect predecessors (such as Service Worker fallbacks) in
  // O(chain length) without scanning unrelated active requests.
  forget(requests: Set<nsIRequest>, request: nsIRequest): void {
    requests.delete(request);

    const replacement = this.replacements.get(request);
    if (replacement) {
      this.replacements.delete(request);
      if (!this.isRedirected(request)) {
        this.forget(requests, replacement);
      }
    }

    const predecessor = this.predecessors.get(request);
    if (predecessor) {
      this.predecessors.delete(request);
      if (requests.has(predecessor) && this.isRequestFinished(predecessor)) {
        this.forget(requests, predecessor);
      }
    }
  },

  observe(subject: nsISupports, topic: string, _data: string | null) {
    // Auto-cleanup when a browsing context is discarded (tab closed, process
    // crash). Gecko notifies "browsing-context-discarded"; there is no
    // "browsing-context-detached" topic, so listening for that one never
    // cleared anything and channels of closed tabs were retained forever.
    if (topic === "browsing-context-discarded") {
      try {
        // BrowsingContext is a WebIDL object, not XPCOM — no QueryInterface needed
        const bc = subject as { id?: number };
        if (bc.id != null) this.clearForContext(bc.id);
      } catch {
        // ignore
      }
      return;
    }

    try {
      // deno-lint-ignore no-explicit-any
      const channel = (subject as any).QueryInterface(Ci.nsIHttpChannel);
      const bcid = channel.loadInfo?.browsingContextID;
      if (!bcid) return;

      if (topic === "http-on-opening-request") {
        const url = channel.URI.spec;
        if (url.startsWith("http") || url.startsWith("https")) {
          // A keepalive request or beacon can start after its tab has gone. Its
          // context was already cleared, so nothing would remove it again.
          // get() can still return a context that is already discarded.
          const context = BrowsingContext.get(bcid);
          if (!context || context.isDiscarded) return;

          const now = Date.now();
          const lastPrune = this.lastPruneAt.get(bcid) ?? 0;
          if (now - lastPrune >= PRUNE_INTERVAL_MS) {
            this.pruneFinished(bcid);
          }

          let requests = this.activeRequests.get(bcid);
          if (!requests) {
            requests = new Set();
            this.activeRequests.set(bcid, requests);
          }
          requests.add(channel);
        }
      } else if (topic === "http-on-stop-request") {
        const requests = this.activeRequests.get(bcid);
        if (requests) {
          this.forget(requests, channel);
          if (requests.size === 0) {
            this.activeRequests.delete(bcid);
            this.lastPruneAt.delete(bcid);
          }
        }
      }
    } catch {
      // Ignore
    }
  },

  // Drop channels that ended without "http-on-stop-request".
  pruneFinished(bcid: number): void {
    const requests = this.activeRequests.get(bcid);
    if (!requests) {
      this.lastPruneAt.delete(bcid);
      return;
    }
    this.lastPruneAt.set(bcid, Date.now());
    for (const request of Array.from(requests)) {
      if (requests.has(request) && this.isRequestFinished(request)) {
        this.forget(requests, request);
      }
    }
    if (requests.size === 0) {
      this.activeRequests.delete(bcid);
      this.lastPruneAt.delete(bcid);
    }
  },

  getActiveCount(bcid: number): number {
    this.pruneFinished(bcid);
    return this.activeRequests.get(bcid)?.size || 0;
  },

  getActiveURLs(bcid: number): string[] {
    this.pruneFinished(bcid);
    const requests = this.activeRequests.get(bcid);
    if (!requests) return [];
    const urls: string[] = [];
    for (const req of requests) {
      try {
        // deno-lint-ignore no-explicit-any
        const channel = req as any;
        if (channel.URI?.spec) {
          urls.push(channel.URI.spec);
        }
      } catch {
        // ignore
      }
    }
    return urls;
  },

  clearForContext(bcid: number): void {
    this.activeRequests.delete(bcid);
    this.lastPruneAt.delete(bcid);
  },
};

GlobalHTTPTracker.init();

export { GlobalHTTPTracker };
