# SPDX-License-Identifier: MPL-2.0
"""Execute only audited, closed-vocabulary scenarios against the packaged browser."""
from contextlib import ExitStack
import time

from dynamic_schema import ADDRESS_OPS, SCHEMA, check_address_sequence
from settings_ui import Mismatch


INSPECTIONS = ("inspect_tab_style", "inspect_active", "inspect_sidebar", "inspect_accessibility", "inspect_workspace",
               "inspect_window_controls", "inspect_panel_chrome", "inspect_content_surface")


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
const colorAlpha = value => {
    const color = (value || "").trim().toLowerCase();
    if (!color) return null;
    if (color === "transparent") return 0;
    const hex = color.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
    if (hex) {
        const digits = hex[1];
        if (digits.length === 4) return parseInt(digits[3] + digits[3], 16) / 255;
        if (digits.length === 8) return parseInt(digits.slice(6), 16) / 255;
        return 1;
    }
    const alpha = token => {
        if (token === undefined) return 1;
        const text = token.trim();
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(text)) return null;
        const number = parseFloat(text);
        return text.endsWith("%") ? number / 100 : number;
    };
    const functional = color.match(/^(rgba?|hsla?|color)\((.*)\)$/);
    if (!functional) return null;
    const kind = functional[1], body = functional[2].trim();
    if (kind === "color") {
        const srgb = body.match(/^srgb\s+([^/]+?)(?:\s*\/\s*([^/]+))?$/);
        if (!srgb || srgb[1].trim().split(/\s+/).length !== 3) return null;
        return alpha(srgb[2]);
    }
    if (body.includes(",")) {
        const parts = body.split(",").map(part => part.trim());
        if (![3, 4].includes(parts.length)) return null;
        return parts.length === 3 ? 1 : alpha(parts[3]);
    }
    const slash = body.split("/");
    if (slash.length > 2 || slash[0].trim().split(/\s+/).filter(Boolean).length !== 3) return null;
    return alpha(slash[1]);
};
const transparentColor = value => colorAlpha(value) === 0;
const opaqueColor = value => {
    const alpha = colorAlpha(value);
    return alpha !== null && alpha >= 1;
};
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
if (["inspect_tab_style", "tabbar_multirow"].includes(arguments[2])) {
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
if (["inspect_window_controls", "menubar_on", "menubar_off"].includes(arguments[2])) {
    const menubar = item("toolbar-menubar");
    if (!menubar || !item("TabsToolbar")) return {unsupported:true};
    inspection.menubar = visible(menubar);
}
if (arguments[2] === "inspect_window_controls") {
    const controls = d.querySelector("#TabsToolbar > .titlebar-buttonbox-container");
    inspection.controlsPresent = !!controls;
    const style = controls ? w.getComputedStyle(controls) : null;
    inspection.controlsDisplayed = !!style && style.display !== "none" &&
        !["hidden", "collapse"].includes(style.visibility);
}
const panelFixture = item("floorp-qa-web-panel");
if (["inspect_panel_chrome", "panel_web_fixture"].includes(arguments[2])) {
    inspection.panelFixture = !!panelFixture;
    inspection.panelSelected = panelFixture?.getAttribute("data-checked") === "true" &&
        panelFixture?.getAttribute("aria-expanded") === "true";
}
if (arguments[2] === "inspect_panel_chrome") {
    const ids = ["panel-sidebar-back", "panel-sidebar-forward", "panel-sidebar-reload",
        "panel-sidebar-go-index", "panel-sidebar-float", "panel-sidebar-open-in-main-window",
        "panel-sidebar-close"];
    const service = Cc["@mozilla.org/accessibilityService;1"].getService(Ci.nsIAccessibilityService);
    let a11yPending = false, controlsPending = false;
    inspection.labels = ids.every(key => {
        const control = item(key);
        if (!control) {
            controlsPending = inspection.panelSelected === true;
            return false;
        }
        const tooltip = control.getAttribute("tooltiptext")?.trim();
        if (!tooltip || tooltip.includes("panelSidebar.header.") ||
            control.getAttribute("aria-label") !== tooltip) return false;
        const accessible = service.getAccessibleFor(control);
        if (!accessible) {
            a11yPending = true;
            return false;
        }
        return accessible.name === tooltip;
    });
    if (a11yPending || controlsPending) return null;
    const iconImage = panelFixture?.querySelector("img");
    if (panelFixture && !iconImage) return null;
    inspection.customIcon = iconImage?.src ===
        "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PGNpcmNsZSBjeD0iOCIgY3k9IjgiIHI9IjgiIGZpbGw9IiNmZjAwZmYiLz48L3N2Zz4=";
    const style = rail ? w.getComputedStyle(rail) : null;
    inspection.railTransparent = !!style && transparentColor(style.backgroundColor) &&
        style.backgroundImage === "none";
    const panelBox = item("panel-sidebar-box"), panelStyle = panelBox ? w.getComputedStyle(panelBox) : null;
    inspection.panelTransparent = !!panelStyle && transparentColor(panelStyle.backgroundColor) &&
        panelStyle.backgroundImage === "none";
}
let designName = "unknown";
try {
    const design = JSON.parse(Services.prefs.getStringPref("floorp.design.configs", "{}"));
    const ui = design?.globalConfigs?.userInterface;
    designName = ["lepton", "photon", "proton", "protonfix", "fluerial"].includes(ui) ? ui :
        (typeof ui === "string" ? "other" : "unknown");
} catch {}
if (["inspect_content_surface", "lepton_fully_dark", "content_pendingpaint"].includes(arguments[2])) {
    const panels = item("tabbrowser-tabpanels");
    if (!panels) return {unsupported:true};
    inspection.fullyDark = Services.prefs.getPrefType("userChrome.theme.fully_dark") === Services.prefs.PREF_BOOL &&
        Services.prefs.getBoolPref("userChrome.theme.fully_dark");
    if (arguments[2] !== "content_pendingpaint") inspection.design = designName;
    inspection.pendingPaint = panels.hasAttribute("pendingpaint");
}
if (arguments[2] === "inspect_content_surface") {
    const tabbox = item("tabbrowser-tabbox"), panels = item("tabbrowser-tabpanels"),
        container = b.closest?.(".browserContainer");
    if (!tabbox || !panels || !container) return {unsupported:true};
    const tabboxStyle = w.getComputedStyle(tabbox), panelStyle = w.getComputedStyle(panels),
        containerStyle = w.getComputedStyle(container);
    inspection.tabboxTransparent = transparentColor(tabboxStyle.backgroundColor);
    inspection.panelsTransparent = transparentColor(panelStyle.backgroundColor);
    inspection.containerOpaque = opaqueColor(containerStyle.backgroundColor);
    inspection.pendingPaintImage = panels.hasAttribute("pendingpaint") &&
        panelStyle.backgroundImage.includes("pendingpaint.png");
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
  case "tabbar_multirow": {
    let design;
    try {
        const raw = Services.prefs.getStringPref("floorp.design.configs", "");
        if (!raw) return false;
        design = JSON.parse(raw);
    } catch { return false; }
    if (!design || typeof design !== "object" || Array.isArray(design)) return false;
    const tabbar = design.tabbar;
    design.tabbar = tabbar && typeof tabbar === "object" && !Array.isArray(tabbar) ? {...tabbar} : {};
    design.tabbar.tabbarStyle = "multirow";
    Services.prefs.setStringPref("floorp.design.configs", JSON.stringify(design));
    break;
  }
  case "menubar_on":
  case "menubar_off":
    if (typeof w.CustomizableUI?.setToolbarVisibility !== "function") return false;
    w.CustomizableUI.setToolbarVisibility("toolbar-menubar", op === "menubar_on");
    break;
  case "panel_web_fixture": {
    const pref = "floorp.panelSidebar.data", fixtureId = "floorp-qa-web-panel";
    const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PGNpcmNsZSBjeD0iOCIgY3k9IjgiIHI9IjgiIGZpbGw9IiNmZjAwZmYiLz48L3N2Zz4=";
    let data;
    try { data = JSON.parse(Services.prefs.getStringPref(pref, "{\\\"data\\\":[]}")); }
    catch { return false; }
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.data)) return false;
    if (!data.data.some(panel => panel?.id === fixtureId)) {
        data.data.push({id:fixtureId, type:"web", url:"about:blank", width:320, icon,
                        userContextId:null, zoomLevel:null, userAgent:null, extensionId:null});
        Services.prefs.setStringPref(pref, JSON.stringify(data));
    }
    let attempts = 0;
    const timer = w.setInterval(() => {
        const button = d.getElementById(fixtureId);
        if (button) {
            w.clearInterval(timer);
            if (button.getAttribute("data-checked") !== "true" ||
                button.getAttribute("aria-expanded") !== "true") button.click();
        } else if (++attempts >= 50) w.clearInterval(timer);
    }, 100);
    break;
  }
  case "lepton_fully_dark": {
    let design;
    try {
        const raw = Services.prefs.getStringPref("floorp.design.configs", "");
        if (!raw) return false;
        design = JSON.parse(raw);
    } catch { return false; }
    if (!design || typeof design !== "object" || Array.isArray(design)) return false;
    const globalConfigs = design.globalConfigs;
    design.globalConfigs = globalConfigs && typeof globalConfigs === "object" &&
        !Array.isArray(globalConfigs) ? {...globalConfigs} : {};
    design.globalConfigs.userInterface = "lepton";
    Services.prefs.setStringPref("floorp.design.configs", JSON.stringify(design));
    Services.prefs.setIntPref("ui.systemUsesDarkTheme", 1);
    Services.prefs.setBoolPref("userChrome.theme.fully_dark", true);
    break;
  }
  case "content_pendingpaint": {
    const panels = d.getElementById("tabbrowser-tabpanels");
    if (!panels) return false;
    panels.setAttribute("pendingpaint", "");
    break;
  }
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
    if result and op:
        # Missing browser APIs are not evidence of a false/disabled setting.
        if result.get("unsupported"):
            raise Mismatch("unsupported-" + op)
        if op in INSPECTIONS:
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
        if op in ("panel_on", "panel_off") and now["panel"] != (op == "panel_on"):
            return None
        if op in ("vertical_on", "vertical_off") and now["vertical"] != (op == "vertical_on"):
            return None
        if op == "tabbar_multirow" and now.get("tabbarStyle") != "multirow":
            return None
        if op in ("menubar_on", "menubar_off") and now.get("menubar") != (op == "menubar_on"):
            return None
        if op == "panel_web_fixture" and not (now.get("panelFixture") and now.get("panelSelected")):
            return None
        if op == "lepton_fully_dark" and not (now.get("design") == "lepton" and now.get("fullyDark")):
            return None
        if op == "content_pendingpaint" and not now.get("pendingPaint"):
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
            if op == "restart":
                history = [observed["id"]]
                saved.clear()
            elif op.startswith("window_"):
                check_window(op, before, window_snapshot(ctx, client, observed), binding, saved)
            ctx.capture(f"s{index}")
            trace.append(dict(op=op, actual={k: observed[k] for k in SCHEMA[op]}))
            prior = observed
    return dict(trace=trace)
