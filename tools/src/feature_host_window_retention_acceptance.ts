// SPDX-License-Identifier: MPL-2.0

// Run against a local feature-host-test build. Memory pressure and the empty
// undo list belong only to the disposable QA profile, never a user's profile.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";
const { args, assembly } = nativeQAArguments(Deno.args);
const offline = args.length === 1 && args[0] === "--settled-offline";
const afterClose = args.length === 1 && args[0] === "--offline-after-close";
if (!assembly || (args.length && !offline && !afterClose)) {
  throw new Error(
    "Expected --bundled-test [--settled-offline | --offline-after-close]",
  );
}

const script = String.raw`
  const { I18nUtils: locale } = ChromeUtils.importESModule(base + "i18n/I18n-Utils.sys.mjs");
  const { featureRecovery } = ChromeUtils.importESModule(base + "BrowserGlue.sys.mjs");
  await until(() => locale.getTranslationProvider()?.t, "initial provider");
  // Inspect only the number of callbacks in this synthetic profile. Never
  // read records, fire a sync or touch the shared client's listener list.
  const { RemoteSettings } = ChromeUtils.importESModule(
    "resource://services-settings/remote-settings.sys.mjs");
  const { BreachAlertsData } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/passwordmgr/BreachAlertsData.sys.mjs");
  const client = RemoteSettings(BreachAlertsData.REMOTE_SETTINGS_COLLECTION);
  // Distinguish startup reads still pending in Gecko from chrome roots
  // that survive their completion. Leave the normal online run unchanged.
  const startupClient = RemoteSettings("third-party-cookie-blocking-exempt-urls");
  if (params.offline) {
    Services.io.offline = true;
    check(Services.io.offline, "disposable browser offline");
  }
  const subscriptions = () => client._listeners.get("sync").length;
  await until(() => subscriptions() > 0, "first panel subscribed");
  const initialSubscriptions = subscriptions();
  const original = locale.getTranslationProvider();
  const title = "featureRecovery.title";
  const translation = original.t(title);
  check(typeof translation === "string" && translation.length && translation !== title,
    "Core recovery labels are translated");
  check(Array.isArray(locale.listeners) && locale.listeners.length > 0, "observable locale subscriptions");
  const initialListeners = locale.listeners.length;
  check(featureRecovery.snapshot().every(r => r.status === "disabled"), "no automatic hosts");
  check(prefs.getIntPref("browser.sessionstore.max_windows_undo") === 0, "empty undo list configured");
  const enabled = JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  const all = JSON.parse(prefs.getStringPref("noraneko.features.all"));
  check(["common", "static"].every(k => params.defaults
    ? all[k].length > 0 && JSON.stringify(enabled[k]) === JSON.stringify(all[k])
    : JSON.stringify(enabled[k]) === JSON.stringify(params.enabled[k]) &&
      enabled[k].every(entry => all[k].includes(entry))), "expected packaged chrome modules");
  function checkUnusedModal(win) {
    if (params.defaults) {
      check(win.document.getElementById("modal-parent-container")?.isConnected,
        "modal container ready in the complete build");
    }
    check(!win.document.getElementById("modal-child-browser"), "no unused modal browser");
  }
  checkUnusedModal(first);
  const Cu = Components.utils;
  const manager = Components.classes["@mozilla.org/memory-reporter-manager;1"]
    .getService(Components.interfaces.nsIMemoryReporterManager);
  const collect = async () => {
    await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
    Cu.forceGC();
    Cu.forceCC();
    Cu.forceGC();
    await new Promise(resolve => manager.minimizeMemoryUsage({run:resolve}));
    await new Promise(resolve => Services.tm.idleDispatchToMainThread({run:resolve}));
  };
  const control = new WeakRef(first);
  const controlDoc = new WeakRef(first.document);
  const weakWindows = [], weakDocs = [], weakNodes = [], samples = [];
  const live = refs => refs.filter(ref => {
    const value = ref.deref();
    return value && !Cu.isDeadWrapper(value);
  }).length;
  // Use a non-persistent category with a synthetic global. One consumer
  // stays pending until after collection. No test code is loaded from disk.
  async function checkStartupReferences() {
    const { BrowserUtils } = ChromeUtils.importESModule("resource://gre/modules/BrowserUtils.sys.mjs");
    const categoryName = "floorp-window-lifetime-qa";
    const gate = Promise.withResolvers();
    const keys = [];
    const calls = [];
    const register = method => {
      const key = "floorp-lifetime-qa.js#" + method;
      Services.catMan.addCategoryEntry(categoryName, key, "Probe." + method, false, false);
      keys.push(key);
    };
    function dispatch(idleDispatch) {
      const payload = {};
      const scope = {
        Probe:{
          start(arg) {
            check(arg === payload, "pending startup received original argument");
            calls.push("start");
            return gate.promise;
          },
          peer(arg) {
            check(arg === payload, "peer received original argument");
            calls.push("peer");
          }
        }
      };
      const done = BrowserUtils.callModulesFromCategory(
        {categoryName, jsGlobal:scope, idleDispatch}, payload);
      return {done, refs:[new WeakRef(scope), new WeakRef(payload)]};
    }
    try {
      register("start");
      register("peer");
      const immediate = dispatch(false);
      check(calls.slice().sort().join() === "peer,start", "peers run before first response");
      let settled = false;
      immediate.done.then(() => { settled = true; });
      await collect();
      check(!settled, "consumer is still pending during collection");
      check(live(immediate.refs) === 0, "dispatcher released both global and arguments before response");
      const tasks = [];
      const idle = {closed:false, requestIdleCallback(fn) { tasks.push(fn); }};
      const later = dispatch(idle);
      check(tasks.length === 2 && calls.length === 2, "idle consumers remain deferred");
      await collect();
      check(live(later.refs) === 2, "queued dispatch retains its inputs");
      tasks.shift()();
      await collect();
      check(live(later.refs) === 2, "remaining idle peer still has the original inputs");
      tasks.shift()();
      await collect();
      check(live(later.refs) === 0, "idle dispatch released inputs before pending response");
      check(calls.slice().sort().join() === "peer,peer,start,start", "idle delivery exactly once");
      const dropped = dispatch(idle);
      idle.closed = true;
      for (const task of tasks.splice(0)) task();
      check(calls.length === 4 && (await dropped.done).length === 2, "closed idle target skipped");
      gate.resolve();
      for (const job of [immediate, later]) {
        const results = await job.done;
        check(results.length === 2 && results.every(r=>r.status === "fulfilled"),
          "startup completion still covers every listener");
      }
    } finally {
      gate.resolve();
      for (const key of keys) Services.catMan.deleteCategoryEntry(categoryName, key, false);
    }
  }
  if (!params.defaults) await checkStartupReferences();
  async function sample(phase) {
    const info = await ChromeUtils.requestProcInfo();
    check(control.deref() === first && controlDoc.deref() === first.document, phase + " live references");
    check(windows().length === 1 && info.pid === pid && bundledReady(first), phase + " live control");
    await until(() => ss.getClosedWindowCount() === 0, phase + " undo entries released");
    check(ss.getClosedWindowCount() === 0, phase + " no stored windows");
    check(locale.getTranslationProvider() === original && original.t(title) === translation,
      phase + " original provider still translates");
    check(locale.listeners.length === initialListeners, phase + " original subscription count");
    samples.push({
      phase, subscriptions:subscriptions(), listeners:locale.listeners.length, bytes:info.memory,
      panelReadPending:!!client._importingPromise, startupReadPending:!!startupClient._importingPromise,
      liveWindows:live(weakWindows), liveDocs:live(weakDocs), liveNodes:live(weakNodes),
      realms:manager.JSMainRuntimeRealmsSystem, heap:manager.heapAllocated, ghost:manager.ghostWindows
    });
  }
  // The shared sender must preserve the native subject and ordering.
  // A strong set of observed windows would invalidate the GC control.
  const notified = new WeakSet();
  let notifications = 0;
  const topic = "browser-delayed-startup-finished";
  const startup = win => {
    notifications++;
    if (win.gBrowserInit?.delayedStartupFinished) notified.add(win);
  };
  async function exercise(privateWindow, olderFirst) {
    const owned = new Set();
    async function open(isPrivate) {
      const previous = locale.getTranslationProvider();
      const before = subscriptions();
      const win = first.OpenBrowserWindow({private:isPrivate});
      owned.add(win);
      await until(() => bundledReady(win) && locale.getTranslationProvider()?.t &&
        locale.getTranslationProvider() !== previous, "secondary provider ready");
      check(notified.has(win), "native delayed startup announced for this window");
      check(ready(win) && PrivateBrowsingUtils.isWindowPrivate(win) === isPrivate, "window mode");
      await until(() => subscriptions() > before, "secondary panel subscribed");
      check(subscriptions() === before + 1, "one subscription per window");
      const provider = locale.getTranslationProvider();
      check(provider.t(title) === translation, "secondary translations");
      checkUnusedModal(win);
      weakWindows.push(new WeakRef(win));
      weakDocs.push(new WeakRef(win.document));
      weakNodes.push(new WeakRef(win.gBrowser.tabContainer));
      return {win,provider};
    }
    async function close(item, expected) {
      const win = item.win;
      checkUnusedModal(win);
      let unloaded = false;
      win.addEventListener("unload", () => { unloaded = true; }, {once:true});
      win.close();
      owned.delete(win);
      await until(() => win.closed && unloaded && windows().length === owned.size + 1, "closed secondary");
      check(subscriptions() === initialSubscriptions + owned.size, "closed panel unsubscribed");
      check(locale.getTranslationProvider() === expected, "last live provider retained");
      check(expected.t(title) === translation, "live provider can still translate");
    }
    try {
      const older = await open(false);
      const newer = await open(privateWindow);
      check(older.provider !== newer.provider && newer.provider !== original, "distinct owners");
      if (olderFirst) {
        await close(older, newer.provider);
        await close(newer, original);
      } else {
        await close(newer, older.provider);
        await close(older, original);
      }
    } finally {
      for (const win of owned) if (!win.closed) win.close();
    }
  }
  await collect();
  await sample("base");
  Services.obs.addObserver(startup, topic);
  try {
    await exercise(false, true);
    await sample("older-first");
    await exercise(true, false);
    await sample("newer-first");
    check(notifications === 4, "one native delayed startup notification per window");
  } finally {
    Services.obs.removeObserver(startup, topic);
  }
  await collect();
  await sample("minimized");
  await collect();
  await sample("second-collection");
  function checkReleased(phase) {
    for (const [kind, refs] of [["windows",weakWindows],["documents",weakDocs],["tab bars",weakNodes]]) {
      check(refs.length === 4 && live(refs) === 0, live(refs) + " retained " + kind + " " + phase);
    }
  }
  // Require release in the ordinary online run too, without waiting for
  // startup reads to settle or switching the profile offline.
  if (!params.offline) {
    check(!Services.io.offline, "online through both collections");
    checkReleased(params.afterClose ? "before switching offline" : "while online");
    if (params.afterClose) Services.io.offline = true;
  }
  if (params.offline || params.afterClose) {
    await until(() => !client._importingPromise && !startupClient._importingPromise,
      "both startup reads settled");
    await collect();
    await sample("settled");
    await collect();
    await sample("settled-again");
    check(Services.io.offline && !client._importingPromise && !startupClient._importingPromise,
      "remained offline with no outstanding startup reads");
    checkReleased("after settlement");
  }
  checkUnusedModal(first);
  return {checks, samples, runtime:Services.appinfo.version, featureCount:enabled.common.length+enabled.static.length};
`;

await runNativeQA(
  "feature-retention",
  script,
  () => {
    const modes = offline
      ? ["none", "undo-closed-tab", "statusbar", "all"]
      : ["none", "all"];
    return modes.map((boot) => {
      const defaults = boot === "all";
      const enabled = {
        common: defaults || boot === "none" ? [] : ["./" + boot + "/index.ts"],
        static: [],
      };
      return {
        boot,
        params: { defaults, offline, afterClose, enabled },
        prefs: {
          "browser.startup.page": 0,
          "browser.newtabpage.enabled": false,
          "browser.sessionstore.max_windows_undo": 0,
          "dom.ipc.processPrelaunch.enabled": false,
          ...(defaults ? {} : {
            "noraneko.features.enabled": JSON.stringify(enabled),
          }),
        },
      };
    });
  },
  assembly,
);
