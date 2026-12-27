# SPDX-License-Identifier: MPL-2.0
"""Execute only audited, closed-vocabulary scenarios against the packaged browser."""
from contextlib import ExitStack
import time

from dynamic_schema import ADDRESS_OPS, SCHEMA, check_address_sequence
from settings_ui import Mismatch


INSPECTIONS = ("inspect_tab_style", "inspect_active", "inspect_sidebar", "inspect_accessibility", "inspect_workspace",
               "inspect_window_controls", "inspect_panel_chrome", "inspect_content_surface", "inspect_rounded_page",
               "inspect_close_hover", "inspect_scrollbar_nodrag", "inspect_oneliner_layout")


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
const inspector = typeof InspectorUtils !== "undefined" ? InspectorUtils : w.InspectorUtils;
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
const cssValue = (style, name) => {
    if (!style) return "";
    if (typeof style.getPropertyValue === "function") return style.getPropertyValue(name);
    return style[name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] || "";
};
const cssPixels = value => (value || "").trim().split(/\s+/).map(part => parseFloat(part))
    .filter(number => Number.isFinite(number));
const radiusIs = (style, expected) => ["border-top-left-radius", "border-top-right-radius",
    "border-bottom-right-radius", "border-bottom-left-radius"].every(name => {
    const parts = cssPixels(cssValue(style, name));
    return parts.length > 0 && parts.every(number => Math.abs(number - expected) <= 0.6);
});
const borderWidthIs = (style, top, right, bottom, left) => {
    const expected = [top, right, bottom, left];
    return ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"]
        .every((name, index) => {
            const parts = cssPixels(cssValue(style, name));
            return parts.length > 0 && Math.abs(parts[0] - expected[index]) <= 0.6;
        });
};
const readDesign = () => {
    try {
        const raw = Services.prefs.getStringPref("floorp.design.configs", "");
        if (!raw) return null;
        const design = JSON.parse(raw);
        return design && typeof design === "object" && !Array.isArray(design) ? design : null;
    } catch { return null; }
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
const panelBox = item("panel-sidebar-box");
const panelOps = ["inspect_panel_chrome", "panel_web_fixture", "panel_overlay_on", "panel_overlay_off",
    "panel_float_on", "panel_float_off"];
if (panelOps.includes(arguments[2])) {
    if (!panelBox) return {unsupported:true};
    inspection.panelFixture = !!panelFixture;
    inspection.panelSelected = panelFixture?.getAttribute("data-checked") === "true" &&
        panelFixture?.getAttribute("aria-expanded") === "true";
    inspection.panelFloating = panelBox?.getAttribute("data-floating") === "true";
    inspection.panelOverlay = panelBox?.getAttribute("data-overlay") === "true";
    if (["panel_float_on", "panel_float_off"].includes(arguments[2])) {
        const before = w.__floorpQAFloatLabelBefore;
        const floatText = item("panel-sidebar-float")?.getAttribute("tooltiptext")?.trim();
        inspection.floatLabelDynamic = typeof before === "string" && !!before.trim() &&
            !!floatText && floatText !== before;
    }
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
    const panelStyle = panelBox ? w.getComputedStyle(panelBox) : null;
    inspection.panelTransparent = !!panelStyle && transparentColor(panelStyle.backgroundColor) &&
        panelStyle.backgroundImage === "none";
    inspection.panelOpaque = !!panelStyle && opaqueColor(panelStyle.backgroundColor);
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
if (arguments[2] === "split_view_fixture") {
    const container = b.closest?.(".browserContainer");
    if (!container) return {unsupported:true};
    inspection.splitView = !!container.parentElement?.classList?.contains("split-view-panel");
}
if (["inspect_rounded_page", "rounded_page_on", "rounded_page_off"].includes(arguments[2])) {
    const design = readDesign();
    const enabled = design?.uiCustomization?.display?.deleteBrowserBorder;
    if (typeof enabled !== "boolean") return {unsupported:true};
    inspection.roundedEnabled = enabled;
    inspection.sheetLoaded = !!item("floorp-DB");
}
if (arguments[2] === "inspect_rounded_page") {
    const tabbox = item("tabbrowser-tabbox"), panels = item("tabbrowser-tabpanels"),
        container = b.closest?.(".browserContainer");
    if (!tabbox || !panels || !container) return {unsupported:true};
    const parent = container.parentElement;
    inspection.splitView = !!parent?.classList?.contains("split-view-panel");
    const tabboxStyle = w.getComputedStyle(tabbox), panelStyle = w.getComputedStyle(panels),
        containerStyle = w.getComputedStyle(container);
    const inner = container.querySelector(".browserStack > browser");
    const innerStyle = inner ? w.getComputedStyle(inner) : null;
    inspection.containerRounded = radiusIs(containerStyle, 15);
    inspection.containerClipped = cssValue(containerStyle, "overflow-x") === "clip" &&
        cssValue(containerStyle, "overflow-y") === "clip";
    inspection.containerFramed = borderWidthIs(containerStyle, 0, 5, 5, 5);
    inspection.containerShadowless = cssValue(containerStyle, "box-shadow") === "none";
    inspection.innerRounded = !!innerStyle && radiusIs(innerStyle, 10);
    inspection.innerSeparated = !!innerStyle && borderWidthIs(innerStyle, 1, 1, 1, 1);
    inspection.legacyTransparent = transparentColor(tabboxStyle.backgroundColor) &&
        transparentColor(panelStyle.backgroundColor);
}
if (["inspect_oneliner_layout", "oneliner_on", "oneliner_off"].includes(arguments[2])) {
    const design = readDesign();
    const enabled = design?.uiCustomization?.chromeExtras?.tabbarOneLiner;
    if (typeof enabled !== "boolean") return {unsupported:true};
    inspection.oneLinerEnabled = enabled;
    const extras = item("floorp-chrome-extras");
    if (!extras?.sheet) return {unsupported:true};
    let oneLinerRules;
    try { oneLinerRules = Array.from(extras.sheet.cssRules || []); } catch { return {unsupported:true}; }
    const oneLinerText = oneLinerRules.map(rule => rule?.cssText || "").join(" ");
    inspection.oneLinerRule = oneLinerText.includes("--uc-oneliner-toolbar-reserve:") &&
        oneLinerText.includes("var(--uc-oneliner-toolbar-reserve)");
    const nav = item("nav-bar"), tabsElement = item("TabsToolbar"), urlbar = item("urlbar-container");
    if (!nav || !tabsElement || !urlbar) return {unsupported:true};
    const navRect = nav.getBoundingClientRect(), tabsRect = tabsElement.getBoundingClientRect(),
        urlbarRect = urlbar.getBoundingClientRect();
    const horizontal = Math.min(navRect.right, tabsRect.right) - Math.max(navRect.left, tabsRect.left);
    const verticalOverlap = Math.min(navRect.bottom, tabsRect.bottom) - Math.max(navRect.top, tabsRect.top);
    inspection.oneLinerSameRow = verticalOverlap > 1;
    inspection.oneLinerOverlap = horizontal > 1 && verticalOverlap > 1;
    const urlbarStyle = w.getComputedStyle(urlbar);
    const urlbarOpacity = parseFloat(cssValue(urlbarStyle, "opacity"));
    inspection.urlbarVisible = urlbarRect.width > 0 && urlbarRect.height > 0 &&
        cssValue(urlbarStyle, "display") !== "none" &&
        !["hidden", "collapse"].includes(cssValue(urlbarStyle, "visibility")) &&
        (!Number.isFinite(urlbarOpacity) || urlbarOpacity > 0);
    inspection.urlbarUsable = inspection.urlbarVisible && urlbarRect.width >= 200;
}
if (["inspect_close_hover", "close_hover_on", "close_hover_off", "close_hover_probe",
        "close_hover_clear"].includes(arguments[2])) {
    const design = readDesign();
    const enabled = design?.uiCustomization?.chromeExtras?.clippedTabCloseButtonOnHover;
    if (typeof enabled !== "boolean") return {unsupported:true};
    inspection.closeEnabled = enabled;
    const extras = item("floorp-chrome-extras");
    if (!extras?.sheet) return {unsupported:true};
    let closeRules;
    try { closeRules = Array.from(extras.sheet.cssRules || []); } catch { return {unsupported:true}; }
    inspection.closeRule = closeRules.some(rule => {
        const selector = rule?.selectorText || "";
        return selector.includes("#TabsToolbar") && selector.includes("closebuttons") &&
            selector.includes(".tab-close-button");
    });
    const tabsElement = item("tabbrowser-tabs"), toolbar = item("TabsToolbar");
    inspection.closeEligible = tabsElement?.getAttribute("closebuttons") === "activetab" &&
        tabsElement?.getAttribute("orient") !== "vertical" && !tabsElement?.hasAttribute("movingtab") &&
        !tabsElement?.hasAttribute("floorp-icon-only-tabs") && !toolbar?.hasAttribute("multibar");
    const allTabs = Array.from(g.tabs), probe = w.__floorpQACloseProbe;
    const probeTab = probe?.panel ? allTabs.find(tab => tab.linkedPanel === probe.panel) || null : null;
    const target = probeTab || allTabs.find(tab => tab !== g.selectedTab &&
        !tab.pinned && !tab.hasAttribute("pinned"));
    const button = target?.querySelector(".tab-close-button");
    inspection.closeTarget = !!button;
    const closeStyle = button ? w.getComputedStyle(button) : null;
    inspection.closeDisplay = !!closeStyle && cssValue(closeStyle, "display") !== "none";
    const visibility = cssValue(closeStyle, "visibility"), opacity = parseFloat(cssValue(closeStyle, "opacity"));
    inspection.closeHidden = visibility === "collapse" && Number.isFinite(opacity) && opacity <= 0.05;
    inspection.closeShown = visibility === "visible" && Number.isFinite(opacity) && opacity >= 0.95;
    if (!button || !target) {
        inspection.closeWithin = false;
    } else {
        const targetRect = target.getBoundingClientRect(), buttonRect = button.getBoundingClientRect();
        inspection.closeWithin = buttonRect.left >= targetRect.left - 1 &&
            buttonRect.right <= targetRect.right + 1 && buttonRect.top >= targetRect.top - 1 &&
            buttonRect.bottom <= targetRect.bottom + 1;
    }
    if (!probeTab || !probe || !Number.isFinite(probe.left) || !Number.isFinite(probe.width) ||
            !Number.isFinite(probe.top) || !Number.isFinite(probe.height)) {
        inspection.closeStable = null;
    } else {
        const rect = probeTab.getBoundingClientRect();
        inspection.closeStable = Math.abs(rect.left - probe.left) <= 1 &&
            Math.abs(rect.width - probe.width) <= 1 && Math.abs(rect.top - probe.top) <= 1 &&
            Math.abs(rect.height - probe.height) <= 1;
    }
}
if (arguments[2] === "inspect_scrollbar_nodrag") {
    if (!inspector || typeof inspector.getAllStyleSheets !== "function") return {unsupported:true};
    const newline = String.fromCharCode(10);
    const source = newline + "scrollbar {" + newline +
        "  -moz-window-dragging: no-drag !important;" + newline + "}" + newline;
    const uri = "data:text/css;charset=utf-8," + encodeURIComponent(source);
    let sheets = [];
    try { sheets = Array.from(inspector.getAllStyleSheets(d, false)).filter(sheet => sheet.href === uri); }
    catch { return {unsupported:true}; }
    inspection.sheetRegistered = sheets.length > 0;
    inspection.sheetUnique = sheets.length === 1;
    let rule = null;
    try { rule = sheets[0]?.cssRules?.[0] || null; } catch { return {unsupported:true}; }
    inspection.ruleBare = rule?.selectorText === "scrollbar";
    inspection.ruleNoDrag = rule?.style?.getPropertyValue("-moz-window-dragging") === "no-drag" &&
        rule?.style?.getPropertyPriority("-moz-window-dragging") === "important";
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
const objectCopy = value => value && typeof value === "object" && !Array.isArray(value) ? {...value} : {};
const updateDesign = update => {
    const design = readDesign();
    if (!design) return false;
    update(design);
    Services.prefs.setStringPref("floorp.design.configs", JSON.stringify(design));
    return true;
};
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
  case "panel_overlay_on":
  case "panel_overlay_off": {
    let config;
    try { config = JSON.parse(Services.prefs.getStringPref("floorp.panelSidebar.config", "{}")); }
    catch { return false; }
    if (!config || typeof config !== "object" || Array.isArray(config)) return false;
    config = {...config, overlay:op === "panel_overlay_on"};
    Services.prefs.setStringPref("floorp.panelSidebar.config", JSON.stringify(config));
    break;
  }
  case "panel_float_on":
  case "panel_float_off": {
    const control = d.getElementById("panel-sidebar-float"), box = d.getElementById("panel-sidebar-box");
    if (!control || !box) return false;
    const desired = op === "panel_float_on";
    if ((box.getAttribute("data-floating") === "true") === desired) return false;
    w.__floorpQAFloatLabelBefore = control.getAttribute("tooltiptext") || "";
    control.click();
    break;
  }
  case "oneliner_on":
  case "oneliner_off": {
    const desired = op === "oneliner_on";
    if (!updateDesign(design => {
        design.uiCustomization = objectCopy(design.uiCustomization);
        design.uiCustomization.chromeExtras = objectCopy(design.uiCustomization.chromeExtras);
        design.uiCustomization.chromeExtras.tabbarOneLiner = desired;
    })) return false;
    break;
  }
  case "close_hover_on":
  case "close_hover_off": {
    const desired = op === "close_hover_on";
    if (!updateDesign(design => {
        design.uiCustomization = objectCopy(design.uiCustomization);
        design.uiCustomization.chromeExtras = objectCopy(design.uiCustomization.chromeExtras);
        design.uiCustomization.chromeExtras.clippedTabCloseButtonOnHover = desired;
    })) return false;
    break;
  }
  case "close_hover_probe": {
    const tabsElement = d.getElementById("tabbrowser-tabs"), toolbar = d.getElementById("TabsToolbar");
    const eligible = tabsElement?.getAttribute("closebuttons") === "activetab" &&
        tabsElement?.getAttribute("orient") !== "vertical" && !tabsElement?.hasAttribute("movingtab") &&
        !tabsElement?.hasAttribute("floorp-icon-only-tabs") && !toolbar?.hasAttribute("multibar");
    if (!eligible) return false;
    const target = tabs.find(tab => tab !== g.selectedTab && !tab.pinned && !tab.hasAttribute("pinned"));
    if (!target?.querySelector(".tab-close-button")) return false;
    if (!inspector || typeof inspector.addPseudoClassLock !== "function") return false;
    const previous = w.__floorpQACloseProbe;
    if (previous?.locked && previous.panel !== target.linkedPanel &&
            typeof inspector.removePseudoClassLock === "function") {
        const old = Array.from(g.tabs).find(tab => tab.linkedPanel === previous.panel);
        if (old && old !== target) inspector.removePseudoClassLock(old, ":hover");
    }
    const rect = target.getBoundingClientRect();
    w.__floorpQACloseProbe = {panel:target.linkedPanel, left:rect.left, width:rect.width,
        top:rect.top, height:rect.height, locked:true};
    inspector.addPseudoClassLock(target, ":hover");
    break;
  }
  case "close_hover_clear": {
    const probe = w.__floorpQACloseProbe;
    const target = probe?.panel ? Array.from(g.tabs).find(tab => tab.linkedPanel === probe.panel) : null;
    if (!target || !inspector || typeof inspector.removePseudoClassLock !== "function") return false;
    inspector.removePseudoClassLock(target, ":hover");
    probe.locked = false;
    break;
  }
  case "split_view_fixture": {
    if (tabs.length < 2 || typeof g.addTabSplitView !== "function") return false;
    if (!g.activeSplitView) g.addTabSplitView(tabs.slice(0, 2), {insertBefore:tabs[0]});
    break;
  }
  case "rounded_page_on":
  case "rounded_page_off": {
    const desired = op === "rounded_page_on";
    if (!updateDesign(design => {
        design.uiCustomization = objectCopy(design.uiCustomization);
        design.uiCustomization.display = objectCopy(design.uiCustomization.display);
        design.uiCustomization.display.deleteBrowserBorder = desired;
    })) return false;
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
                if key not in result:
                    raise Mismatch("unsupported-" + op + "-" + key)
                value = result[key]
                if value is None and None in choices:
                    continue
                if (type(value) is not type(choices[0])
                        or (type(value) is str and value not in choices)):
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
        if op in ("panel_overlay_on", "panel_overlay_off") and now.get("panelOverlay") != (op == "panel_overlay_on"):
            return None
        if op in ("panel_float_on", "panel_float_off"):
            floating = op == "panel_float_on"
            if now.get("panelFloating") != floating or now.get("floatLabelDynamic") is not True:
                return None
        if op in ("oneliner_on", "oneliner_off"):
            enabled = op == "oneliner_on"
            if (now.get("oneLinerEnabled") != enabled or now.get("oneLinerRule") != enabled or
                    now.get("oneLinerSameRow") != enabled):
                return None
        if op in ("close_hover_on", "close_hover_off"):
            enabled = op == "close_hover_on"
            if now.get("closeEnabled") != enabled or now.get("closeRule") != enabled:
                return None
        if op == "close_hover_probe" and not (now.get("closeEligible") and now.get("closeTarget") and
                now.get("closeDisplay") and now.get("closeShown") and now.get("closeWithin") and
                now.get("closeStable")):
            return None
        if op == "close_hover_clear" and not (now.get("closeTarget") and now.get("closeHidden") and
                now.get("closeStable") and not now.get("closeShown")):
            return None
        if op == "split_view_fixture" and now.get("splitView") is not True:
            return None
        if op in ("rounded_page_on", "rounded_page_off"):
            enabled = op == "rounded_page_on"
            if now.get("roundedEnabled") != enabled or now.get("sheetLoaded") != enabled:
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
