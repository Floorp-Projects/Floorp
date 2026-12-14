// SPDX-License-Identifier: MPL-2.0

// Run against a local feature-host-test build. Memory pressure and the empty
// undo list belong only to the disposable QA profile, never a user's profile.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";
const { args, assembly } = nativeQAArguments(Deno.args);
if (args.length || !assembly) throw new Error("Expected --bundled-test");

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
    : enabled[k].length === 0), "expected packaged chrome modules");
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
      liveWindows:live(weakWindows), liveDocs:live(weakDocs), liveNodes:live(weakNodes),
      realms:manager.JSMainRuntimeRealmsSystem, heap:manager.heapAllocated, ghost:manager.ghostWindows
    });
  }
  async function exercise(privateWindow, olderFirst) {
    const owned = new Set();
    async function open(isPrivate) {
      const previous = locale.getTranslationProvider();
      const before = subscriptions();
      const win = first.OpenBrowserWindow({private:isPrivate});
      owned.add(win);
      await until(() => bundledReady(win) && locale.getTranslationProvider()?.t &&
        locale.getTranslationProvider() !== previous, "secondary provider ready");
      check(ready(win) && PrivateBrowsingUtils.isWindowPrivate(win) === isPrivate, "window mode");
      await until(() => subscriptions() > before, "secondary panel subscribed");
      check(subscriptions() === before + 1, "one subscription per window");
      const provider = locale.getTranslationProvider();
      check(provider.t(title) === translation, "secondary translations");
      weakWindows.push(new WeakRef(win));
      weakDocs.push(new WeakRef(win.document));
      weakNodes.push(new WeakRef(win.gBrowser.tabContainer));
      return {win,provider};
    }
    async function close(item, expected) {
      const win = item.win;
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
  await exercise(false, true);
  await sample("older-first");
  await exercise(true, false);
  await sample("newer-first");
  await collect();
  await sample("minimized");
  await collect();
  await sample("second-collection");
  return {checks, samples, runtime:Services.appinfo.version, featureCount:enabled.common.length+enabled.static.length};
`;

await runNativeQA(
  "feature-retention",
  script,
  () =>
    [false, true].map((defaults) => ({
      boot: defaults ? "all" : "none",
      params: { defaults },
      prefs: {
        "browser.startup.page": 0,
        "browser.newtabpage.enabled": false,
        "browser.sessionstore.max_windows_undo": 0,
        "dom.ipc.processPrelaunch.enabled": false,
        ...(defaults ? {} : {
          "noraneko.features.enabled": JSON.stringify({
            common: [],
            static: [],
          }),
        }),
      },
    })),
  assembly,
);
