# SPDX-License-Identifier: MPL-2.0
"""Execute only audited, closed-vocabulary scenarios against the packaged browser."""
from contextlib import ExitStack
import time

from dynamic_schema import (ADDRESS_OPS, SUPPLEMENT_SCHEMA as SCHEMA,
                            check_address_sequence, check_burst_sequence)
from settings_ui import Mismatch


INSPECTIONS = ("inspect_tab_style", "inspect_active", "inspect_sidebar", "inspect_accessibility", "inspect_workspace")


def matches(value, choices):
    return any(type(value) is type(choice) and value == choice for choice in choices)


def validate(steps):
    if type(steps) is not list or not 2 <= len(steps) <= 12:
        raise ValueError("Expected 2 to 12 browser steps")
    operations = []
    for step in steps:
        if type(step) is not dict or set(step) != {"op", "expect"}:
            raise ValueError("Invalid browser step")
        op, expect = step["op"], step["expect"]
        if type(op) is not str or op not in SCHEMA or type(expect) is not dict:
            raise ValueError("Unknown browser operation")
        schema = SCHEMA[op]
        if expect.keys() != schema.keys() or not all(matches(expect[k], choices) for k, choices in schema.items()):
            raise ValueError("Invalid expected browser observations")
        operations.append(op)
    if operations.count("restart") > 2:
        raise ValueError("Too many browser restarts")
    check_burst_sequence(operations)
    return operations


def wait(probe, label):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(.1)
    raise Mismatch(label)


CHROME = """
const w = window.wrappedJSObject, g = w.gBrowser, d = w.document;
const windows = Array.from(Services.wm.getEnumerator("navigator:browser"));
const id = win => String(win.browsingContext.id);
const visible = el => !!el?.checkVisibility({visibilityProperty:true,opacityProperty:true}) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
const {PrivateBrowsingUtils:pbu} = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
"""

OBSERVE = CHROME + """
if (arguments[2] === "inspect_workspace" &&
    (w.closed || !w.gBrowserInit || !g?.tabContainer || !g.selectedBrowser)) return null;
const t = g.selectedTab, b = g.selectedBrowser, strip = g.tabContainer;
if (!w.gBrowserInit.delayedStartupFinished || !t || t.hidden || !t.linkedPanel ||
    t.hasAttribute("pending") || b.webProgress.isLoadingDocument || !b.browsingContext.currentWindowGlobal ||
    Array.from(g.tabs).some(tab => tab.closing) || !windows.includes(w)) return null;
const url = b.currentURI.spec;
const page = url === arguments[0] ? "first" : url === arguments[1] ? "last" :
    ["about:blank", "about:newtab", "about:home", "about:privatebrowsing"].includes(url) ? "blank" : "other";
const title = b.contentTitle;
if ((page === "first" || page === "last") &&
    (title !== (page === "first" ? "First" : "Last") || t.label !== title)) return null;
const item = key => d.getElementById(key);
const menu = item("PanelUI-menu-button");
const rail = item("panel-sidebar-select-box");
const vertical = !!strip.verticalMode;
const sidebar = w.SidebarController;
const inspection = {};
if (["panel_on", "panel_off", "panel_burst"].includes(arguments[2])) {
    inspection.panelEnabled = Services.prefs.getBoolPref("floorp.panelSidebar.enabled");
}
if (arguments[2] === "inspect_workspace") {
    if (pbu.isWindowPrivate(w)) return {unsupported:true};
    // Observe only the current browser window. Workspace setup and tab
    // attribution can complete after the browser's delayed startup event.
    if (d.readyState !== "complete" || !item("mainPopupSet") ||
        typeof w.workspacesFuncs?.getSelectedWorkspaceID !== "function" || !g.visibleTabs) return null;
    const workspace = w.workspacesFuncs.getSelectedWorkspaceID();
    const owner = t.getAttribute("floorpWorkspaceId");
    if (typeof workspace !== "string" || !workspace.trim() || !owner) return null;
    const shown = Array.from(g.visibleTabs).filter(tab => !tab.hidden && visible(tab));
    inspection.startup = w.gBrowserInit.delayedStartupFinished === true;
    inspection.readyState = d.readyState;
    inspection.mainPopupSet = item("mainPopupSet").isConnected === true;
    inspection.tabContainer = strip.isConnected === true && strip.ownerDocument === d;
    inspection.selectedTab = shown.includes(t) && t.linkedBrowser === b && t.ownerDocument === d;
    inspection.workspaceSelected = !!workspace.trim();
    inspection.workspaceMatched = owner === workspace;
    inspection.visibleTabs = shown.length;
}
if (arguments[2] === "inspect_sidebar") {
    const prefs = Services.prefs, box = item("sidebar-box");
    if (!box || typeof sidebar?.isOpen !== "boolean" ||
        prefs.getPrefType("floorp.panelSidebar.enabled") !== prefs.PREF_BOOL) return {unsupported:true};
    inspection.sidebarOpen = sidebar.isOpen;
    inspection.sidebarVisible = visible(box);
    inspection.panelEnabled = prefs.getBoolPref("floorp.panelSidebar.enabled");
}
if (arguments[2] === "inspect_tab_style") {
    const prefs = Services.prefs;
    // Never infer the stored style from Firefox or normalize an invalid value.
    if (prefs.getPrefType("floorp.design.configs") !== prefs.PREF_STRING ||
        !prefs.prefHasUserValue("floorp.design.configs") ||
        prefs.getPrefType("sidebar.verticalTabs") !== prefs.PREF_BOOL ||
        prefs.getPrefType("sidebar.revamp") !== prefs.PREF_BOOL) return {unsupported:true};
    try {
        const design = JSON.parse(prefs.getStringPref("floorp.design.configs"));
        inspection.tabbarStyle = design.tabbar?.tabbarStyle;
    } catch { return {unsupported:true}; }
    inspection.vertical = prefs.getBoolPref("sidebar.verticalTabs");
    inspection.revamp = prefs.getBoolPref("sidebar.revamp");
}
if (arguments[2] === "inspect_accessibility") {
    if (!["first", "last"].includes(page)) return {unsupported:true};
    const service = Cc["@mozilla.org/accessibilityService;1"].getService(Ci.nsIAccessibilityService);
    const tab = service.getAccessibleFor(t);
    if (!tab) return null;
    const state = {};
    tab.getState(state, {});
    inspection.tabRole = tab.role === Ci.nsIAccessibleRole.ROLE_PAGETAB;
    inspection.selectedState = !!(state.value & Ci.nsIAccessibleStates.STATE_SELECTED);
    inspection.accessibleName = tab.name;
    let ancestor = tab.parent;
    inspection.listRole = false;
    for (let depth = 0; ancestor && depth < 8; depth++, ancestor = ancestor.parent) {
        if (ancestor.role === Ci.nsIAccessibleRole.ROLE_PAGETABLIST) {
            inspection.listRole = true;
            break;
        }
    }
}
if (arguments[2] === "inspect_active") {
    if (!["first", "last"].includes(page)) return {unsupported:true};
    const bc = b.browsingContext;
    inspection.active = bc.isActive;
    inspection.docShellIsActive = b.docShellIsActive;
    inspection.loaded = !b.webProgress.isLoadingDocument &&
        bc.currentWindowGlobal.isCurrentGlobal && b.documentURI?.spec === url;
    inspection.linkedPanel = !!item(t.linkedPanel)?.contains(b) && t.linkedBrowser === b;
    inspection.label = t.label;
}
if (vertical !== Services.prefs.getBoolPref("sidebar.verticalTabs", false) ||
    (vertical && !item("vertical-tabs")?.contains(strip)) ||
    !!rail !== Services.prefs.getBoolPref("floorp.panelSidebar.enabled", false)) return null;
return {
    id:id(w), windows:windows.length, private:pbu.isWindowPrivate(w),
    tabs:g.tabs.length, selected:Array.from(g.tabs).indexOf(t)+1, page,
    vertical, panel:visible(rail) && !!item("panel-sidebar-box"),
    sidebar:sidebar.isOpen && sidebar.currentID === "viewBookmarksSidebar" && visible(item("sidebar-box")),
    tablist:visible(strip) && strip.getAttribute("aria-multiselectable") === "true",
    named:visible(t) && t.hasAttribute("selected") &&
        !!(t.getAttribute("aria-label") || t.getAttribute("label"))?.trim() &&
        !!(menu?.getAttribute("aria-label") || menu?.getAttribute("label"))?.trim(),
    ...inspection
};
"""

# The first launch may have several onboarding tabs. Isolate the scenario
# before its first operation, without touching the restored state later.
INITIAL = CHROME + """
if (windows.length !== 1 || pbu.isWindowPrivate(w)) return false;
// Restore the previous session in this scenario's disposable profile.
// The post-restart selected document is observed before subsequent tab actions.
Services.prefs.setIntPref("browser.startup.page", 3);
const original = Array.from(g.tabs);
g.selectedTab = g.addTrustedTab("about:blank", {skipAnimation:true});
for (const t of original) g.removeTab(t, {animate:false});
return true;
"""

# A single synchronous script keeps the duplicate writes in one turn. Count
# completed external calls and Gecko notifications, not internal setter calls.
PANEL_BURST = CHROME + """
const key = "floorp.panelSidebar.enabled", prefs = Services.prefs;
if (!g.tabContainer.verticalMode || !prefs.getBoolPref(key)) return null;
let writes = 0;
const changes = [];
const observer = (_, topic, name) => {
    if (topic === "nsPref:changed" && name === key) changes.push(prefs.getBoolPref(key));
};
prefs.addObserver(key, observer);
try {
    for (const enabled of [false, false, true, true]) {
        prefs.setBoolPref(key, enabled);
        writes++;
        if (prefs.getBoolPref(key) !== enabled ||
            changes.length !== Math.ceil(writes / 2) ||
            changes[changes.length - 1] !== enabled) return null;
    }
    return {writes, notifications:changes.length};
} finally {
    prefs.removeObserver(key, observer);
}
"""

ACT = CHROME + """
const op = arguments[0];
const tabs = Array.from(g.tabs), index = tabs.indexOf(g.selectedTab);
switch (op) {
  case "tab_new":
    if (tabs.length >= 8) return false;
    g.selectedTab = g.addTrustedTab("about:blank", {index:tabs.length, skipAnimation:true});
    break;
  case "tab_close":
    if (tabs.length <= 1) return false;
    w.BrowserCommands.closeTabOrWindow();
    break;
  case "tab_next":
  case "tab_previous":
    g.tabContainer.advanceSelectedTab(op === "tab_next" ? 1 : -1, true);
    break;
  case "tab_first":
  case "tab_last":
    g.selectedTab = tabs[op === "tab_first" ? 0 : tabs.length-1];
    break;
  case "sidebar_open": w.SidebarController.show("viewBookmarksSidebar"); break;
  case "sidebar_close": w.SidebarController.hide(); break;
  case "vertical_on":
  case "vertical_off":
    Services.prefs.setBoolPref("sidebar.verticalTabs", op === "vertical_on"); break;
  case "panel_on":
  case "panel_off":
    Services.prefs.setBoolPref("floorp.panelSidebar.enabled", op === "panel_on"); break;
  default: return false;
}
return true;
"""


# An unselected restored tab may still be pending. Switching to it starts
# its first document load. Listen before the single action so an interim
# about:blank is not mistaken for the restored document. Never wait for an
# expected URL or remove the immediate check on an already loaded cache hit.
SELECT = CHROME + """
const done = arguments[1];
const pending = new Set(Array.from(g.tabs).filter(t => t.hasAttribute("pending")));
const restored = new Set();
let timer, target;
function finish(ok) {
    if (timer) w.clearTimeout(timer);
    g.tabContainer.removeEventListener("SSTabRestored", onRestore, true);
    done(ok);
}
function onRestore(event) {
    restored.add(event.target);
    if (target && event.target === target) finish(g.selectedTab === target);
}
g.tabContainer.addEventListener("SSTabRestored", onRestore, true);
timer = w.setTimeout(() => finish(false), 15000);
if (!(() => {
""" + ACT + """
})()) { finish(false); return; }
target = g.selectedTab;
if (!pending.has(target) || restored.has(target)) finish(true);
"""


def state(ctx, client, op=None):
    result = client.script(OBSERVE, ctx.pages.first, ctx.pages.last, op)
    if result and op in INSPECTIONS:
        # Missing browser APIs are not evidence of a false/disabled setting.
        if result.get("unsupported"):
            raise Mismatch("unsupported-" + op)
        for key, choices in SCHEMA[op].items():
            if (key not in result or type(result[key]) is not type(choices[0])
                    or (type(result[key]) is str and result[key] not in choices)):
                raise Mismatch("unsupported-" + op + "-" + key)
    return result


def navigate(ctx, client, op):
    from browser import _bind_start_tab

    url = ctx.pages.first if op == "navigate_first" else ctx.pages.last
    start = len(ctx.pages.visits)
    try:
        _bind_start_tab(client)
        client.navigate(url)
        if url not in ctx.pages.visits[start:]:
            raise Mismatch("missing-loopback-request")
        if not client.script("""return location.href === arguments[0] &&
            document.querySelector("h1")?.innerText === document.title &&
            document.visibilityState === "visible";""", url):
            raise Mismatch("missing-loopback-document")
    finally:
        client.context("chrome")


def window_snapshot(ctx, client, observed):
    # Compare local identities, never put handles, IDs or URLs in a trace.
    # Two normal windows can have identical counts, labels and privacy.
    snapshot = client.script(CHROME + """
        const {NavigableManager} = ChromeUtils.importESModule(
            "chrome://remote/content/shared/NavigableManager.sys.mjs");
        const tabs = Array.from(g.tabs);
        if (!tabs.length || tabs.length > 8 || tabs.some(t => t.closing)) return null;
        const pages = tabs.map(t => {
            const url = t.linkedBrowser.currentURI.spec;
            if (url === arguments[0]) return "first";
            if (url === arguments[1]) return "last";
            if (["about:blank", "about:newtab", "about:home", "about:privatebrowsing"].includes(url))
                return "blank";
            return "other";
        });
        return {id:id(w), live:windows.map(id), private:pbu.isWindowPrivate(w), pages,
                selected:tabs.indexOf(g.selectedTab)+1,
                handles:tabs.map(t => NavigableManager.getIdForBrowser(t.linkedBrowser))};
    """, ctx.pages.first, ctx.pages.last)
    if not snapshot:
        raise Mismatch("missing-window-snapshot")
    live, handles, pages = snapshot["live"], snapshot["handles"], snapshot["pages"]
    selected = snapshot["selected"]
    if (snapshot["id"] != observed["id"] or snapshot["id"] not in live
            or len(set(live)) != len(live) or len(live) != observed["windows"]
            or snapshot["private"] is not observed["private"]
            or not all(handles) or len(set(handles)) != len(handles)
            or len(handles) != len(pages) or len(handles) != observed["tabs"]
            or not 1 <= selected <= len(handles) or selected != observed["selected"]
            or pages[selected-1] != observed["page"]):
        raise Mismatch("window-state-changed")
    return snapshot


def switch_window(client, op, previous, history):
    current = previous["id"]
    if op in ("window_new", "window_private"):
        existing = client.script(CHROME + "return windows.map(id);")
        if len(existing) >= 4:
            raise Mismatch("window-limit")
        client.script(CHROME + "w.OpenBrowserWindow({private:arguments[0]});", op == "window_private")
        target = None
    else:
        if len(history) < 2 or history[-1] != current:
            raise Mismatch("missing-prior-window")
        target = history[-2]
        existing = []

    def binding():
        return client.script(CHROME + """
            const [target, previous] = arguments;
            const matches = windows.filter(win => target ? id(win) === target : !previous.includes(id(win)));
            if (matches.length !== 1 || !matches[0].gBrowserInit?.delayedStartupFinished) return null;
            const {NavigableManager} = ChromeUtils.importESModule(
              "chrome://remote/content/shared/NavigableManager.sys.mjs");
            const win = matches[0];
            return [id(win), NavigableManager.getIdForBrowser(win.gBrowser.selectedBrowser)];
        """, target, existing)

    ident, handle = wait(binding, "missing-target-window")
    client.context("content")
    client.switch(handle)
    client.context("chrome")
    if client.script(CHROME + "return id(w);") != ident:
        raise Mismatch("wrong-window-selected")
    if op == "window_close":
        if not client.script(CHROME + """
            const source = windows.find(win => id(win) === arguments[0]);
            if (!source || source === w || !windows.some(win => win !== source && !pbu.isWindowPrivate(win)))
                return false;
            source.BrowserCommands.tryToCloseWindow();
            return true;
        """, current):
            raise Mismatch("cannot-close-last-normal-window")
        history.remove(current)
    if ident in history:
        history.remove(ident)
    history.append(ident)
    return ident, handle


def check_window(op, before, after, binding, saved):
    ident, handle = binding
    if after["id"] != ident or after["handles"][after["selected"]-1] != handle:
        raise Mismatch("wrong-window-content")
    live = set(before["live"])
    if op in ("window_new", "window_private"):
        if ident in live or after["private"] is not (op == "window_private"):
            raise Mismatch("wrong-new-window")
        live.add(ident)
    else:
        expected = saved.get(ident)
        if not expected or any(after[k] != expected[k] for k in ("private", "handles", "pages", "selected")):
            raise Mismatch("prior-window-content-changed")
        if op == "window_close":
            live.remove(before["id"])
    if set(after["live"]) != live:
        raise Mismatch("unexpected-window-set")
    if op == "window_close":
        saved.pop(before["id"], None)
    else:
        saved[before["id"]] = before


def settled(ctx, client, op, prior):
    def read():
        now = state(ctx, client, op)
        if not now:
            return None
        if op in ("sidebar_open", "sidebar_close") and now["sidebar"] != (op == "sidebar_open"):
            return None
        if op in ("panel_on", "panel_off", "panel_burst"):
            # Preference writes are global. A matching rail in a different
            # window or a switch between private and normal is not evidence.
            if any(now[k] != prior[k] for k in ("id", "private", "windows", "vertical")):
                raise Mismatch("unexpected-panel-window")
            enabled = op != "panel_off"
            if now["panel"] is not enabled or now.get("panelEnabled") is not enabled:
                return None
        if op in ("vertical_on", "vertical_off") and now["vertical"] != (op == "vertical_on"):
            return None
        if op in ("window_new", "window_private", "window_close"):
            if now["windows"] != prior["windows"] + (-1 if op == "window_close" else 1):
                return None
        if op in ("tab_new", "tab_close") and now["tabs"] != prior["tabs"] + (1 if op == "tab_new" else -1):
            return None
        if not now["tablist"] or not now["named"]:
            return None
        return now
    return wait(read, "unstable-browser-" + op)


def run(ctx, steps):
    operations = validate(steps)
    check_address_sequence(operations)
    trace = []
    with ExitStack() as guest, ExitStack() as stack:
        if operations[-1] in ADDRESS_OPS:
            import dynamic_address
            url = dynamic_address.prepare(ctx, guest)
        client = stack.enter_context(ctx.launch())
        client.context("chrome")
        if client.script(INITIAL) is not True:
            raise Mismatch("invalid-initial-window")
        prior = wait(lambda: state(ctx, client), "missing-initial-tab")
        if prior["tabs"] != 1 or prior["page"] != "blank":
            raise Mismatch("unexpected-initial-tabs")
        history = [prior["id"]]
        saved = {}
        for index, op in enumerate(operations):
            if op in ADDRESS_OPS:
                source = settled(ctx, client, op, prior)
                if (source["private"] or source["windows"] != 1 or source["tabs"] != 1
                        or source["page"] not in ("first", "last", "blank")
                        or source["page"] != prior["page"] or source["id"] != prior["id"]):
                    raise Mismatch("unexpected-address-source")
                actual = dynamic_address.measure(ctx, client, url, op, source["page"])
                actual.update(named=source["named"], tablist=source["tablist"])
                ctx.capture(f"s{index}")
                trace.append(dict(op=op, actual=actual))
                break
            if op == "restart":
                stack.close()
                client = stack.enter_context(ctx.launch())
                client.context("chrome")
            elif op.startswith("navigate_"):
                navigate(ctx, client, op)
            elif op == "panel_burst":
                measured = client.script(PANEL_BURST)
                if (type(measured) is not dict or set(measured) != {"writes", "notifications"}
                        or not all(matches(v, SCHEMA[op][k]) for k, v in measured.items())):
                    raise Mismatch("unexpected-panel-notifications")
            elif op.startswith("window_"):
                before = window_snapshot(ctx, client, prior)
                binding = switch_window(client, op, prior, history)
            elif op in ("tab_first", "tab_last", "tab_next", "tab_previous"):
                result = client.command("WebDriver:ExecuteAsyncScript", {"script": SELECT, "args": [op]})
                if result["value"] is not True:
                    raise Mismatch("tab-restore-incomplete")
            elif op not in INSPECTIONS and client.script(ACT, op) is not True:
                raise Mismatch("unavailable-browser-" + op)
            observed = settled(ctx, client, op, prior)
            if op == "panel_burst":
                observed.update(measured)
                if observed["id"] != prior["id"] or not all(
                        matches(observed.get(k), choices) for k, choices in SCHEMA[op].items()):
                    raise Mismatch("unexpected-panel-state")
            if op == "restart":
                history = [observed["id"]]
                saved.clear()
            elif op.startswith("window_"):
                check_window(op, before, window_snapshot(ctx, client, observed), binding, saved)
            ctx.capture(f"s{index}")
            trace.append(dict(op=op, actual={k: observed[k] for k in SCHEMA[op]}))
            prior = observed
    return dict(trace=trace)
