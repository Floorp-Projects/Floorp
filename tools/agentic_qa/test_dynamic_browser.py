# SPDX-License-Identifier: MPL-2.0
"""Offline guardrails for generated browser actions. No browser or network required."""
from contextlib import contextmanager
import json
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, call, patch

import dynamic_browser as browser
from dynamic_schema import SCHEMA
from settings_ui import Mismatch


def step(op, **values):
    return dict(op=op, expect={name: allowed[0] for name, allowed in SCHEMA[op].items()} | values)


class BrowserScenarios(unittest.TestCase):
    def test_closed_shape_and_exact_types_before_launch(self):
        good = step("navigate_first")
        ctx = Mock()
        for invalid in (
            [], [good], [good]*13, [step("restart")]*3, (good, good),
            [good, dict(good, args=["https://example.invalid/"])],
            [good, dict(good, op="script")], [good, dict(good, op=[])],
            [good, dict(good, expect={})], [good, dict(good, expect=None)],
            [good, step("navigate_first", page="https://example.invalid/")],
            [good, step("navigate_first", code="throw 1")],
            [good, step("tab_new", selected=True)], [good, step("tab_new", selected=1.0)],
            [good, step("tab_close", tabs=0)], [good, step("window_new", windows=5)],
            [good, step("window_private", private=1)], [good, step("sidebar_open", sidebar=0)],
            [good, step("panel_on", named=False)], [good, step("restart", private=True)],
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                browser.run(ctx, invalid)
        ctx.launch.assert_not_called()
        self.assertEqual(browser.validate([good]*10 + [step("restart")]*2),
                         ["navigate_first"]*10 + ["restart"]*2)

    def test_independent_pref_and_active_inspections_never_write_state(self):
        client = Mock()
        ctx = SimpleNamespace(pages=SimpleNamespace(first="first", last="last"))
        style = step("inspect_tab_style", tabbarStyle="multirow", vertical=False, revamp=True)
        active = step("inspect_active", page="last", label="Last")
        for probe in (style, active, step("inspect_sidebar"), step("inspect_accessibility"),
                      step("inspect_window_controls"), step("inspect_panel_chrome"),
                      step("inspect_content_surface"), step("inspect_rounded_page"), step("inspect_close_hover"),
                      step("inspect_scrollbar_nodrag")):
            op, expected = probe["op"], probe["expect"]
            client.script.return_value = expected
            self.assertEqual(browser.state(ctx, client, op), expected)
            for field in expected:
                for value in (None, 1, "invalid"):
                    if value is None and None in SCHEMA[op][field]:
                        continue
                    client.script.return_value = expected | {field: value}
                    with self.assertRaisesRegex(Mismatch, "unsupported-" + op):
                        browser.state(ctx, client, op)
            client.script.return_value = {"unsupported": True}
            with self.assertRaisesRegex(Mismatch, "unsupported-" + op):
                browser.state(ctx, client, op)
        unmeasured = step("inspect_close_hover")["expect"] | {"closeStable": None}
        client.script.return_value = unmeasured
        self.assertEqual(browser.state(ctx, client, "inspect_close_hover"), unmeasured)
        # An actual inconsistency remains in the trace for the verifier.
        for op, observed in [
            ("inspect_tab_style", style["expect"] | {"vertical": True, "revamp": False}),
            ("inspect_accessibility", step("inspect_accessibility")["expect"] | {"selectedState": False}),
            ("inspect_active", active["expect"] | {"active": False, "linkedPanel": False}),
        ]:
            client.script.return_value = observed
            self.assertEqual(browser.state(ctx, client, op), observed)
        self.assertNotIn("setBoolPref", browser.OBSERVE)
        self.assertNotIn("setStringPref", browser.OBSERVE)

    def test_workspace_readiness_is_window_local_and_never_inferred_from_startup(self):
        js = """
        const assert = require("node:assert/strict");
        const [source, expected] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const page = {currentURI:{spec:"about:blank"}, webProgress:{isLoadingDocument:false},
                      browsingContext:{currentWindowGlobal:{}}};
        const elements = {mainPopupSet:{isConnected:true},
                          "PanelUI-menu-button":{getAttribute:()=>"Menu"}};
        const doc = {readyState:"complete", getElementById:key=>elements[key]};
        const shown = {ownerDocument:doc, isConnected:true, checkVisibility:()=>true,
                       getBoundingClientRect:()=>({width:50,height:20})};
        let owner = "workspace-A";
        const tab = {...shown, linkedBrowser:page, linkedPanel:"panel",
                     hasAttribute:key=>key==="selected",
                     getAttribute:key=>key==="floorpWorkspaceId" ? owner : "name"};
        const g = {tabContainer:{...shown,getAttribute:()=>"true"}, tabs:[tab], visibleTabs:[tab],
                   selectedBrowser:page, selectedTab:tab};
        const funcs = {getSelectedWorkspaceID:()=>"workspace-A"};
        const w = {gBrowser:g, document:doc, browsingContext:{id:1}, SidebarController:{isOpen:false},
                   gBrowserInit:{delayedStartupFinished:true},workspacesFuncs:funcs};
        const services = {wm:{getEnumerator:()=>[w,{workspacesFuncs:funcs}]},
                          prefs:{getBoolPref:()=>false}};
        const chrome = {importESModule:()=>({PrivateBrowsingUtils:{isWindowPrivate:win=>!!win.private}})};
        const execute = Function("window","Services","ChromeUtils","return function(){"+source+"}")(
            {wrappedJSObject:w}, services, chrome);
        const read = ()=>execute("first","last","inspect_workspace");
        for (const [object, key, value] of [[w,"closed",true],[doc,"readyState","loading"],
            [w.gBrowserInit,"delayedStartupFinished",false],[elements,"mainPopupSet",null],
            [g,"tabContainer",null],[g,"selectedTab",null],[w,"workspacesFuncs",null]]) {
            const previous = object[key];
            object[key] = value;
            assert.equal(read(),null);
            object[key] = previous;
        }
        w.private = true;
        assert.deepEqual(read(),{unsupported:true});
        w.private = false;
        owner = null;
        assert.equal(read(),null);
        owner = "different";
        assert.equal(read().workspaceMatched,false);
        owner = "workspace-A";
        g.visibleTabs = [shown];
        assert.equal(read().selectedTab,false);
        g.visibleTabs = [tab,shown,{...shown,hidden:true}];
        const state = read();
        for (const [key,value] of Object.entries(expected)) assert.equal(state[key],value,key);
        assert(!JSON.stringify(state).includes("workspace-A"));
        """
        expected = step("inspect_workspace", windows=2, visibleTabs=2)["expect"]
        subprocess.run(["node", "-e", js], input=json.dumps([browser.OBSERVE, expected]),
                       text=True, check=True, timeout=10)

    def test_workspace_inspection_keeps_actual_mismatch_and_takes_no_action(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        steps = [step("inspect_workspace"), step("inspect_workspace")]
        result = steps[0]["expect"]
        client.script.side_effect = [True, dict(id="A", tabs=1, page="blank"), result,
                                     dict(result, workspaceMatched=False)]
        trace = browser.run(ctx, steps)["trace"]
        self.assertIs(trace[1]["actual"]["workspaceMatched"], False)
        self.assertEqual(ctx.capture.call_args_list, [call("s0"), call("s1")])
        self.assertEqual([c.args[0] for c in client.script.call_args_list], [browser.INITIAL]+[browser.OBSERVE]*3)
        for bad in (dict(workspaceMatched=False), dict(private=True), dict(visibleTabs=0),
                    dict(windows=5), dict(readyState="loading")):
            with self.assertRaises(ValueError):
                browser.validate([steps[0], step("inspect_workspace", **bad)])

    def test_inspect_does_not_dispatch_an_action(self):
        client = Mock()
        client.script.return_value = True

        @contextmanager
        def launch():
            yield client

        ctx = SimpleNamespace(launch=launch, capture=Mock())
        steps = [step("inspect_sidebar"), step("inspect_sidebar")]
        with patch.object(browser, "state", return_value=dict(id="A", tabs=1, page="blank")), \
                patch.object(browser, "settled", return_value=steps[0]["expect"]):
            browser.run(ctx, steps)
        client.script.assert_called_once_with(browser.INITIAL)
        self.assertEqual(ctx.capture.call_args_list, [call("s0"), call("s1")])

    def test_lazy_tab_must_finish_restore_without_a_second_selection(self):
        client = Mock()
        client.script.return_value = True
        client.command.return_value = {"value": False}

        @contextmanager
        def launch():
            yield client

        ctx = SimpleNamespace(launch=launch, capture=Mock())
        with patch.object(browser, "state", return_value=dict(id="A", tabs=1, page="blank")), self.assertRaisesRegex(
                Mismatch, "tab-restore-incomplete"):
            browser.run(ctx, [step("tab_first"), step("inspect_active")])
        client.command.assert_called_once_with("WebDriver:ExecuteAsyncScript",
                                               {"script": browser.SELECT, "args": ["tab_first"]})
        self.assertLess(browser.SELECT.index("addEventListener"), browser.SELECT.index("advanceSelectedTab"))
        self.assertIn("!pending.has(target)", browser.SELECT)
        ctx.capture.assert_not_called()

    def test_generated_vocabulary(self):
        for op, fields in SCHEMA.items():
            self.assertEqual(fields["named"], [True])
            self.assertEqual(fields["tablist"], [True])
            self.assertEqual(browser.validate([step(op), step("navigate_last")]), [op, "navigate_last"])
            for field in fields:
                short = step(op)
                del short["expect"][field]
                with self.assertRaises(ValueError):
                    browser.validate([step("navigate_first"), short])

    def test_chrome_surface_probes_use_fixed_dom_and_preserve_preferences(self):
        js = """
        const assert = require("node:assert/strict");
        const [OBSERVE, ACT] = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        function makeEl(attrs={}, style={}) {
            const computed = {display:"flex", visibility:"visible",
                              backgroundColor:"rgba(0, 0, 0, 0)", backgroundImage:"none", ...style};
            computed.getPropertyValue = key => computed[key] ??
                computed[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? "";
            const classes = new Set(String(attrs.class || "").split(/\s+/).filter(Boolean));
            const e = {
                attrs:{...attrs},
                style:computed,
                isConnected:true, hidden:false, closing:false, children:[], img:null, parentElement:null,
                checkVisibility:()=>e.visible !== false,
                getBoundingClientRect:()=>{
                    const left = e.left ?? 0, top = e.top ?? 0,
                        width = e.width ?? 10, height = e.height ?? 10;
                    return {left, top, width, height, right:left + width, bottom:top + height};
                },
                getAttribute:key=>Object.hasOwn(e.attrs,key) ? e.attrs[key] : null,
                hasAttribute:key=>Object.hasOwn(e.attrs,key),
                setAttribute:(key,value)=>{ e.attrs[key] = String(value); },
                removeAttribute:key=>{ delete e.attrs[key]; },
                contains:node=>e.children.includes(node),
                querySelector:selector=>selector === "img" ? e.img : null,
                click:()=>{}
            };
            e.classList = {
                contains:name=>classes.has(name),
                add:name=>classes.add(name),
                remove:name=>classes.delete(name)
            };
            return e;
        }
        const elements = {};
        const add = (id, attrs={}, style={}) => elements[id] = makeEl(attrs, style);
        const menu = add("PanelUI-menu-button", {"aria-label":"Menu"});
        const menubar = add("toolbar-menubar");
        menubar.visible = false;
        const tabsToolbar = add("TabsToolbar");
        const nav = add("nav-bar");
        nav.width = 500;
        nav.height = 35;
        const urlbar = add("urlbar-container");
        urlbar.width = 300;
        urlbar.height = 20;
        tabsToolbar.left = 0;
        tabsToolbar.top = 35;
        tabsToolbar.width = 800;
        tabsToolbar.height = 35;
        const controls = makeEl({}, {display:"none"});
        const rail = add("panel-sidebar-select-box");
        const panelBox = add("panel-sidebar-box");
        const sidebarBox = add("sidebar-box");
        sidebarBox.visible = false;
        const tabbox = add("tabbrowser-tabbox", {}, {backgroundColor:"rgb(255, 255, 255)"});
        const panels = add("tabbrowser-tabpanels", {}, {backgroundColor:"rgb(255, 255, 255)"});
        const inactiveContainer = makeEl({}, {backgroundColor:"rgba(0, 0, 0, 0)"});
        const container = makeEl({}, {backgroundColor:"rgb(32, 32, 32)"});
        const innerBrowser = makeEl({});
        const normalParent = makeEl({class:"browserSidebarContainer"});
        container.parentElement = normalParent;
        container.querySelector = selector=>selector === ".browserStack > browser" ? innerBrowser : null;
        const setBorder = (el, radius, widths, overflow, shadow) => {
            for (const side of ["top-left", "top-right", "bottom-right", "bottom-left"])
                el.style["border-" + side + "-radius"] = radius;
            for (const [side, width] of Object.entries(widths))
                el.style["border-" + side + "-width"] = width;
            if (overflow !== null) {
                el.style["overflow-x"] = overflow;
                el.style["overflow-y"] = overflow;
            }
            if (shadow !== null) el.style["box-shadow"] = shadow;
        };
        const applyRoundedGeometry = enabled => {
            setBorder(container, enabled ? "15px" : "0px",
                      {top:enabled ? "0px" : "0px", right:enabled ? "5px" : "0px",
                       bottom:enabled ? "5px" : "0px", left:enabled ? "5px" : "0px"},
                      enabled ? "clip" : "visible", enabled ? "none" : "0px 0px 4px rgb(0, 0, 0)");
            setBorder(innerBrowser, enabled ? "10px" : "0px",
                      {top:enabled ? "1px" : "0px", right:enabled ? "1px" : "0px",
                       bottom:enabled ? "1px" : "0px", left:enabled ? "1px" : "0px"},
                      null, null);
        };
        applyRoundedGeometry(false);
        for (const id of ["panel-sidebar-back", "panel-sidebar-forward", "panel-sidebar-reload",
                "panel-sidebar-go-index", "panel-sidebar-float", "panel-sidebar-open-in-main-window",
                "panel-sidebar-close"])
            add(id, {tooltiptext:id + " label", "aria-label":id + " label"});
        const floatButton = elements["panel-sidebar-float"];
        const setFloatText = floating => {
            const text = floating ? "Dock panel" : "Float panel";
            floatButton.attrs.tooltiptext = text;
            floatButton.attrs["aria-label"] = text;
        };
        setFloatText(false);
        floatButton.click = ()=>{
            const floating = panelBox.attrs["data-floating"] === "true";
            if (floating) panelBox.attrs["data-floating"] = "false";
            else panelBox.attrs["data-floating"] = "true";
            setFloatText(!floating);
            syncPanelConfig();
        };
        syncPanelConfig();
        const doc = {
            readyState:"complete",
            getElementById:key=>elements[key] || null,
            querySelector:selector=>selector === "#TabsToolbar > .titlebar-buttonbox-container" ? controls :
                selector === ".browserContainer" ? inactiveContainer : null
        };
        const browserObj = {
            currentURI:{spec:"about:blank"}, webProgress:{isLoadingDocument:false},
            browsingContext:{isActive:true, currentWindowGlobal:{}},
            contentTitle:"", docShellIsActive:true, documentURI:{spec:"about:blank"}
        };
        browserObj.closest = selector=>selector === ".browserContainer" ? container : null;
        const tab = makeEl({selected:"", "aria-label":"Tab"});
        tab.linkedBrowser = browserObj;
        tab.linkedPanel = "panel";
        tab.label = "";
        const strip = makeEl({"aria-multiselectable":"true", closebuttons:"activetab"});
        strip.verticalMode = false;
        elements["tabbrowser-tabs"] = strip;
        const g = {selectedTab:tab, selectedBrowser:browserObj, tabContainer:strip, tabs:[tab]};
        g.addTabSplitView = splitTabs=>{
            normalParent.classList.add("split-view-panel");
            g.activeSplitView = {tabs:splitTabs};
            syncDesign();
            return g.activeSplitView;
        };
        const intervals = [];
        const w = {
            closed:false, gBrowser:g, document:doc, browsingContext:{id:1},
            gBrowserInit:{delayedStartupFinished:true},
            SidebarController:{isOpen:false, currentID:""},
            getComputedStyle:el=>el.style,
            setInterval:fn=>{ intervals.push(fn); return intervals.length; },
            clearInterval:()=>{},
            CustomizableUI:{setToolbarVisibility:(id,value)=>{ assert.equal(id,"toolbar-menubar"); menubar.visible = value; }}
        };
        const types = {
            "floorp.panelSidebar.enabled":"bool", "sidebar.verticalTabs":"bool", "sidebar.revamp":"bool",
            "userChrome.theme.fully_dark":"bool", "floorp.design.configs":"string",
            "floorp.panelSidebar.data":"string", "floorp.panelSidebar.config":"string",
            "ui.systemUsesDarkTheme":"int"
        };
        const values = {
            "floorp.panelSidebar.enabled":true, "sidebar.verticalTabs":false, "sidebar.revamp":true,
            "floorp.design.configs":JSON.stringify({
                globalConfigs:{userInterface:"proton", faviconColor:false},
                tabbar:{tabbarStyle:"horizontal", multiRowTabBar:{maxRowEnabled:true, maxRow:2}},
                uiCustomization:{display:{deleteBrowserBorder:false}, chromeExtras:{clippedTabCloseButtonOnHover:false, hiddenTabCloseButton:false, tabbarOneLiner:false}, other:{keep:true}},
                other:{keep:true}
            }),
            "floorp.panelSidebar.config":JSON.stringify({overlay:false, position_start:true}),
            "floorp.panelSidebar.data":JSON.stringify({data:[
                {id:"existing-panel", type:"static", url:"floorp//bookmarks", width:0}
            ]})
        };
        function syncFixture() {
            let parsed;
            try { parsed = JSON.parse(values["floorp.panelSidebar.data"]); } catch { return; }
            const row = parsed.data.find(panel => panel.id === "floorp-qa-web-panel");
            if (!row || elements[row.id]) return;
            const fixture = makeEl({"data-checked":"false", "aria-expanded":"false"});
            fixture.img = {src:row.icon};
            fixture.click = ()=>{
                const selected = fixture.attrs["data-checked"] === "true";
                fixture.attrs["data-checked"] = selected ? "false" : "true";
                fixture.attrs["aria-expanded"] = selected ? "false" : "true";
            };
            elements[row.id] = fixture;
        }
        function syncPanelConfig() {
            let config = {};
            try { config = JSON.parse(values["floorp.panelSidebar.config"]); } catch {}
            const floating = panelBox.attrs["data-floating"] === "true";
            const overlay = config.overlay === true && !floating;
            panelBox.attrs["data-overlay"] = overlay ? "true" : "false";
            panelBox.style.backgroundColor = overlay || floating ? "rgb(32, 32, 32)" : "rgba(0, 0, 0, 0)";
            panelBox.style.backgroundImage = "none";
        }
        const hoverLocks = new Set();
        let closeButton = null, closeButtonOwner = null;
        const syncChromeExtras = ()=>{
            let design = {};
            try { design = JSON.parse(values["floorp.design.configs"]); } catch {}
            const enabled = design.uiCustomization?.chromeExtras?.clippedTabCloseButtonOnHover === true;
            const oneLiner = design.uiCustomization?.chromeExtras?.tabbarOneLiner === true;
            const extras = elements["floorp-chrome-extras"] || (elements["floorp-chrome-extras"] = makeEl({}));
            const rules = [];
            if (enabled) rules.push({selectorText:
                '#TabsToolbar:not([multibar]) #tabbrowser-tabs[closebuttons="activetab"] .tab-close-button'});
            if (oneLiner) rules.push({cssText:
                ':root{--uc-oneliner-toolbar-reserve:240px;--uc-navbar-width:max(40vw, calc(275px + var(--uc-oneliner-toolbar-reserve)))}'});
            extras.sheet = {cssRules:rules};
            tabsToolbar.left = oneLiner ? 500 : 0;
            tabsToolbar.top = oneLiner ? 0 : 35;
            const eligible = strip.attrs.closebuttons === "activetab" && strip.attrs.orient !== "vertical" &&
                !Object.hasOwn(strip.attrs, "movingtab") && !Object.hasOwn(strip.attrs, "floorp-icon-only-tabs") &&
                !Object.hasOwn(elements.TabsToolbar.attrs, "multibar");
            if (closeButton) {
                closeButton.style.display = enabled && eligible ? "inline-flex" : "none";
                closeButton.style.visibility = enabled && eligible && hoverLocks.has(closeButtonOwner) ? "visible" : "collapse";
                closeButton.style.opacity = enabled && eligible && hoverLocks.has(closeButtonOwner) ? "1" : "0";
            }
        };
        function syncDesign() {
            let design;
            try { design = JSON.parse(values["floorp.design.configs"]); } catch { return; }
            const enabled = design.uiCustomization?.display?.deleteBrowserBorder === true;
            if (enabled) {
                if (!elements["floorp-DB"]) elements["floorp-DB"] = makeEl({});
            } else delete elements["floorp-DB"];
            applyRoundedGeometry(enabled && !normalParent.classList.contains("split-view-panel"));
            syncChromeExtras();
        }
        function syncPrefs(key) {
            if (key === "floorp.panelSidebar.data") syncFixture();
            if (key === "floorp.panelSidebar.config") syncPanelConfig();
            if (key === "floorp.design.configs") syncDesign();
        }
        const prefs = {
            PREF_BOOL:32, PREF_STRING:128, PREF_INT:64,
            getPrefType:key=>Object.hasOwn(values,key) ?
                ({bool:32, string:128, int:64})[types[key]] : 0,
            prefHasUserValue:key=>Object.hasOwn(values,key),
            getBoolPref:(key,fallback)=>Object.hasOwn(values,key) ? values[key] : fallback,
            getStringPref:(key,fallback)=>Object.hasOwn(values,key) ? values[key] : fallback,
            setBoolPref:(key,value)=>{ values[key] = value; },
            setIntPref:(key,value)=>{ values[key] = value; },
            setStringPref:(key,value)=>{ values[key] = value; syncPrefs(key); }
        };
        const Services = {wm:{getEnumerator:()=>[w]}, prefs};
        const ChromeUtils = {importESModule:()=>({PrivateBrowsingUtils:{isWindowPrivate:win=>!!win.private}})};
        const accessService = {
            missing:false,
            getAccessibleFor(el) { return this.missing ? null : {name:el.getAttribute("aria-label")}; }
        };
        const Cc = {"@mozilla.org/accessibilityService;1":{getService:()=>accessService}};
        const Ci = {nsIAccessibilityService:{}};
        const noDragNewline = String.fromCharCode(10);
        const noDragSource = noDragNewline + "scrollbar {" + noDragNewline +
            "  -moz-window-dragging: no-drag !important;" + noDragNewline + "}" + noDragNewline;
        const noDragUri = "data:text/css;charset=utf-8," + encodeURIComponent(noDragSource);
        const noDragRule = {selectorText:"scrollbar", style:{
            getPropertyValue:key=>key === "-moz-window-dragging" ? "no-drag" : "",
            getPropertyPriority:key=>key === "-moz-window-dragging" ? "important" : ""
        }};
        const noDragSheet = {href:noDragUri, cssRules:[noDragRule]};
        const inspectorSheets = [noDragSheet];
        const InspectorUtils = {
            getAllStyleSheets:()=>inspectorSheets,
            addPseudoClassLock:(el, pseudo)=>{
                assert.equal(pseudo, ":hover");
                hoverLocks.add(el);
                syncChromeExtras();
            },
            removePseudoClassLock:(el, pseudo)=>{
                assert.equal(pseudo, ":hover");
                hoverLocks.delete(el);
                syncChromeExtras();
            }
        };
        function compile(source) {
            return Function("window", "Services", "ChromeUtils", "Cc", "Ci", "InspectorUtils",
                "return function(){"+source+"}")(
                {wrappedJSObject:w}, Services, ChromeUtils, Cc, Ci, InspectorUtils);
        }
        const observe = compile(OBSERVE), act = compile(ACT);
        const read = op=>observe("first", "last", op);
        syncChromeExtras();

        let state = read("inspect_window_controls");
        assert.equal(state.menubar, false);
        assert.equal(state.controlsPresent, true);
        assert.equal(state.controlsDisplayed, false);
        menubar.visible = true;
        state = read("menubar_on");
        assert.equal(state.menubar, true);
        assert.equal(Object.hasOwn(state, "controlsPresent"), false);
        controls.style.display = "flex";
        assert.equal(read("inspect_window_controls").controlsDisplayed, true);
        delete elements["toolbar-menubar"];
        assert.deepEqual(read("inspect_window_controls"), {unsupported:true});
        elements["toolbar-menubar"] = menubar;

        state = read("inspect_panel_chrome");
        assert.equal(state.panelFixture, false);
        assert.equal(state.panelSelected, false);
        assert.equal(state.customIcon, false);
        assert.equal(act("panel_web_fixture"), true);
        assert.equal(intervals.length, 1);
        intervals.shift()();
        const panelData = JSON.parse(values["floorp.panelSidebar.data"]).data;
        assert.equal(panelData.length, 2);
        assert.equal(panelData[0].id, "existing-panel");
        const fixtureRow = panelData[1];
        assert.equal(fixtureRow.id, "floorp-qa-web-panel");
        assert.equal(fixtureRow.type, "web");
        assert.equal(fixtureRow.url, "about:blank");
        assert(fixtureRow.icon.startsWith("data:image/svg+xml;base64,"));
        state = read("panel_web_fixture");
        assert.equal(state.panelFixture, true);
        assert.equal(state.panelSelected, true);
        assert.equal(act("panel_web_fixture"), true);
        assert.equal(intervals.length, 1);
        intervals.shift()();
        state = read("panel_web_fixture");
        assert.equal(state.panelFixture, true);
        assert.equal(state.panelSelected, true);
        state = read("inspect_panel_chrome");
        for (const key of ["labels", "customIcon", "railTransparent", "panelTransparent"])
            assert.equal(state[key], true, key);
        elements["panel-sidebar-back"].attrs.tooltiptext = "panelSidebar.header.back";
        assert.equal(read("inspect_panel_chrome").labels, false);
        elements["panel-sidebar-back"].attrs.tooltiptext = "panel-sidebar-back label";
        accessService.missing = true;
        assert.equal(read("inspect_panel_chrome"), null);
        accessService.missing = false;
        const iconImage = elements["floorp-qa-web-panel"].img;
        elements["floorp-qa-web-panel"].img = null;
        assert.equal(read("inspect_panel_chrome"), null);
        elements["floorp-qa-web-panel"].img = iconImage;
        elements["floorp-qa-web-panel"].img.src = "data:image/svg+xml;base64,wrong";
        assert.equal(read("inspect_panel_chrome").customIcon, false);
        elements["floorp-qa-web-panel"].img.src = fixtureRow.icon;
        rail.style.backgroundColor = "rgb(255, 255, 255)";
        assert.equal(read("inspect_panel_chrome").railTransparent, false);
        rail.style.backgroundColor = "rgba(0, 0, 0, 0)";
        panelBox.style.backgroundColor = "rgb(255, 255, 255)";
        assert.equal(read("inspect_panel_chrome").panelTransparent, false);
        panelBox.style.backgroundColor = "rgba(0, 0, 0, 0)";
        state = read("inspect_panel_chrome");
        assert.equal(state.panelOverlay, false);
        assert.equal(state.panelFloating, false);
        assert.equal(state.panelOpaque, false);
        assert.equal(Object.hasOwn(state, "floatLabelDynamic"), false);
        delete elements["panel-sidebar-box"];
        assert.deepEqual(read("inspect_panel_chrome"), {unsupported:true});
        elements["panel-sidebar-box"] = panelBox;

        assert.equal(act("panel_overlay_on"), true);
        assert.equal(JSON.parse(values["floorp.panelSidebar.config"]).overlay, true);
        assert.equal(JSON.parse(values["floorp.panelSidebar.config"]).position_start, true);
        state = read("panel_overlay_on");
        assert.equal(state.panelOverlay, true);
        state = read("inspect_panel_chrome");
        assert.equal(state.panelOverlay, true);
        assert.equal(state.panelOpaque, true);
        assert.equal(state.panelTransparent, false);
        assert.equal(act("panel_overlay_off"), true);
        state = read("panel_overlay_off");
        assert.equal(state.panelOverlay, false);
        assert.equal(read("inspect_panel_chrome").panelTransparent, true);

        assert.equal(act("panel_float_on"), true);
        state = read("panel_float_on");
        assert.equal(state.panelFloating, true);
        assert.equal(state.floatLabelDynamic, true);
        state = read("inspect_panel_chrome");
        assert.equal(state.labels, true);
        assert.equal(state.panelOpaque, true);
        assert.equal(state.panelTransparent, false);
        assert.equal(act("panel_float_off"), true);
        state = read("panel_float_off");
        assert.equal(state.panelFloating, false);
        assert.equal(state.floatLabelDynamic, true);
        state = read("inspect_panel_chrome");
        assert.equal(state.labels, true);
        assert.equal(state.panelTransparent, true);
        values["floorp.panelSidebar.config"] = "not-json";
        assert.equal(act("panel_overlay_on"), false);
        values["floorp.panelSidebar.config"] = JSON.stringify({overlay:false, position_start:true});

        state = read("inspect_oneliner_layout");
        assert.equal(state.oneLinerEnabled, false);
        assert.equal(state.oneLinerRule, false);
        assert.equal(state.oneLinerSameRow, false);
        assert.equal(state.oneLinerOverlap, false);
        assert.equal(state.urlbarVisible, true);
        assert.equal(state.urlbarUsable, true);
        assert.equal(act("oneliner_on"), true);
        let oneLinerDesign = JSON.parse(values["floorp.design.configs"]);
        assert.equal(oneLinerDesign.uiCustomization.chromeExtras.tabbarOneLiner, true);
        assert.deepEqual(oneLinerDesign.uiCustomization.other, {keep:true});
        state = read("oneliner_on");
        assert.equal(state.oneLinerEnabled, true);
        assert.equal(state.oneLinerRule, true);
        state = read("inspect_oneliner_layout");
        assert.equal(state.oneLinerSameRow, true);
        assert.equal(state.oneLinerOverlap, false);
        tabsToolbar.left = 0;
        assert.equal(read("inspect_oneliner_layout").oneLinerOverlap, true);
        tabsToolbar.left = 500;
        urlbar.width = 100;
        assert.equal(read("inspect_oneliner_layout").urlbarUsable, false);
        urlbar.width = 300;
        urlbar.style.opacity = "0";
        state = read("inspect_oneliner_layout");
        assert.equal(state.urlbarVisible, false);
        assert.equal(state.urlbarUsable, false);
        delete urlbar.style.opacity;
        assert.equal(read("inspect_oneliner_layout").urlbarVisible, true);
        elements["floorp-chrome-extras"].sheet = {cssRules:[{cssText:':root{--uc-navbar-width:40vw}'}]};
        assert.equal(read("inspect_oneliner_layout").oneLinerRule, false);
        syncChromeExtras();
        assert.equal(read("inspect_oneliner_layout").oneLinerRule, true);
        delete elements["floorp-chrome-extras"].sheet;
        assert.equal(read("inspect_oneliner_layout").unsupported, true);
        elements["floorp-chrome-extras"].sheet = {get cssRules() { throw new Error("denied"); }};
        assert.equal(read("inspect_oneliner_layout").unsupported, true);
        syncChromeExtras();
        assert.equal(act("oneliner_off"), true);
        state = read("oneliner_off");
        assert.equal(state.oneLinerEnabled, false);
        assert.equal(state.oneLinerRule, false);
        assert.equal(read("inspect_oneliner_layout").oneLinerSameRow, false);

        const pinnedTab = makeEl({selected:null, "aria-label":"Pinned"});
        pinnedTab.pinned = true;
        pinnedTab.linkedPanel = "pinned-panel";
        const pinnedButton = makeEl({}, {display:"none", visibility:"collapse", opacity:"0"});
        pinnedTab.querySelector = selector=>selector === ".tab-close-button" ? pinnedButton : null;
        g.tabs.push(pinnedTab);
        const backgroundTab = makeEl({selected:null, "aria-label":"Background"});
        closeButton = makeEl({}, {display:"none", visibility:"collapse", opacity:"0"});
        backgroundTab.querySelector = selector=>selector === ".tab-close-button" ? closeButton : null;
        backgroundTab.pinned = false;
        backgroundTab.linkedPanel = "background-panel";
        closeButtonOwner = backgroundTab;
        g.tabs.push(backgroundTab);
        syncChromeExtras();
        state = read("inspect_close_hover");
        assert.equal(state.closeEnabled, false);
        assert.equal(state.closeRule, false);
        assert.equal(state.closeEligible, true);
        assert.equal(state.closeTarget, true);
        assert.equal(state.closeDisplay, false);
        assert.equal(state.closeStable, null);
        assert.equal(act("close_hover_on"), true);
        const closeDesign = JSON.parse(values["floorp.design.configs"]);
        assert.equal(closeDesign.uiCustomization.chromeExtras.clippedTabCloseButtonOnHover, true);
        assert.equal(closeDesign.uiCustomization.chromeExtras.hiddenTabCloseButton, false);
        assert.deepEqual(closeDesign.uiCustomization.other, {keep:true});
        state = read("close_hover_on");
        assert.equal(state.closeEnabled, true);
        assert.equal(state.closeRule, true);
        state = read("inspect_close_hover");
        assert.equal(state.closeDisplay, true);
        assert.equal(state.closeHidden, true);
        assert.equal(state.closeShown, false);
        assert.equal(act("close_hover_probe"), true);
        assert.equal(hoverLocks.has(backgroundTab), true);
        assert.equal(hoverLocks.has(pinnedTab), false);
        assert.equal(hoverLocks.has(g.selectedTab), false);
        state = read("close_hover_probe");
        for (const key of ["closeEligible", "closeTarget", "closeDisplay", "closeShown",
                "closeWithin", "closeStable"])
            assert.equal(state[key], true, key);
        closeButton.left = 20;
        assert.equal(read("inspect_close_hover").closeWithin, false);
        closeButton.left = 0;
        backgroundTab.height = 30;
        assert.equal(read("inspect_close_hover").closeStable, false);
        backgroundTab.height = 10;
        backgroundTab.top = 25;
        assert.equal(read("inspect_close_hover").closeStable, false);
        backgroundTab.top = 0;
        assert.equal(read("inspect_close_hover").closeStable, true);
        const probeSecondTab = makeEl({selected:null, "aria-label":"Second"});
        const secondButton = makeEl({}, {display:"none", visibility:"collapse", opacity:"0"});
        probeSecondTab.querySelector = selector=>selector === ".tab-close-button" ? secondButton : null;
        probeSecondTab.pinned = false;
        probeSecondTab.linkedPanel = "second-panel";
        g.tabs.push(probeSecondTab);
        backgroundTab.pinned = true;
        assert.equal(act("close_hover_probe"), true);
        assert.equal(hoverLocks.has(probeSecondTab), true);
        assert.equal(hoverLocks.has(backgroundTab), false);
        hoverLocks.clear();
        syncChromeExtras();
        backgroundTab.pinned = false;
        g.tabs.splice(g.tabs.indexOf(probeSecondTab), 1);
        delete w.__floorpQACloseProbe;
        assert.equal(act("close_hover_probe"), true);
        state = read("close_hover_probe");
        assert.equal(state.closeShown, true);
        assert.equal(act("close_hover_clear"), true);
        assert.equal(hoverLocks.has(backgroundTab), false);
        state = read("close_hover_clear");
        assert.equal(state.closeTarget, true);
        assert.equal(state.closeHidden, true);
        assert.equal(state.closeShown, false);
        assert.equal(state.closeStable, true);
        g.tabs.splice(g.tabs.indexOf(backgroundTab), 1);
        state = read("inspect_close_hover");
        assert.equal(state.closeStable, null);
        g.tabs.push(backgroundTab);
        strip.attrs.orient = "vertical";
        syncChromeExtras();
        state = read("inspect_close_hover");
        assert.equal(state.closeEligible, false);
        assert.equal(state.closeDisplay, false);
        delete strip.attrs.orient;
        syncChromeExtras();
        assert.equal(act("close_hover_off"), true);
        state = read("close_hover_off");
        assert.equal(state.closeEnabled, false);
        assert.equal(state.closeRule, false);
        g.tabs.splice(g.tabs.indexOf(backgroundTab), 1);
        g.tabs.splice(g.tabs.indexOf(pinnedTab), 1);
        closeButton = null;
        closeButtonOwner = null;
        delete w.__floorpQACloseProbe;

        state = read("inspect_scrollbar_nodrag");
        for (const key of ["sheetRegistered", "sheetUnique", "ruleBare", "ruleNoDrag"])
            assert.equal(state[key], true, key);
        inspectorSheets.push(noDragSheet);
        state = read("inspect_scrollbar_nodrag");
        assert.equal(state.sheetRegistered, true);
        assert.equal(state.sheetUnique, false);
        inspectorSheets.length = 0;
        state = read("inspect_scrollbar_nodrag");
        assert.equal(state.sheetRegistered, false);
        assert.equal(state.sheetUnique, false);
        inspectorSheets.push({href:noDragUri, get cssRules() { throw new Error("denied"); }});
        assert.equal(read("inspect_scrollbar_nodrag").unsupported, true);
        inspectorSheets.length = 0;
        inspectorSheets.push(noDragSheet);

        assert.equal(act("tabbar_multirow"), true);
        let design = JSON.parse(values["floorp.design.configs"]);
        assert.equal(design.tabbar.tabbarStyle, "multirow");
        assert.equal(design.tabbar.multiRowTabBar.maxRow, 2);
        assert.deepEqual(design.other, {keep:true});
        assert.equal(design.globalConfigs.userInterface, "proton");
        assert.equal(read("inspect_tab_style").tabbarStyle, "multirow");

        assert.equal(act("lepton_fully_dark"), true);
        design = JSON.parse(values["floorp.design.configs"]);
        assert.equal(design.globalConfigs.userInterface, "lepton");
        assert.equal(design.globalConfigs.faviconColor, false);
        assert.equal(design.tabbar.tabbarStyle, "multirow");
        assert.deepEqual(design.other, {keep:true});
        assert.equal(values["ui.systemUsesDarkTheme"], 1);
        assert.equal(values["userChrome.theme.fully_dark"], true);
        state = read("lepton_fully_dark");
        assert.equal(state.design, "lepton");
        assert.equal(state.fullyDark, true);
        assert.equal(state.pendingPaint, false);

        state = read("inspect_rounded_page");
        assert.equal(state.roundedEnabled, false);
        assert.equal(state.sheetLoaded, false);
        assert.equal(state.containerRounded, false);
        assert.equal(state.legacyTransparent, false);
        assert.equal(act("rounded_page_on"), true);
        design = JSON.parse(values["floorp.design.configs"]);
        assert.equal(design.uiCustomization.display.deleteBrowserBorder, true);
        assert.deepEqual(design.uiCustomization.other, {keep:true});
        assert.equal(design.globalConfigs.userInterface, "lepton");
        assert.equal(design.tabbar.tabbarStyle, "multirow");
        state = read("rounded_page_on");
        assert.equal(state.roundedEnabled, true);
        assert.equal(state.sheetLoaded, true);
        tabbox.style.backgroundColor = "rgba(0, 0, 0, 0)";
        panels.style.backgroundColor = "rgba(0, 0, 0, 0)";
        state = read("inspect_rounded_page");
        for (const key of ["roundedEnabled", "sheetLoaded", "containerRounded", "containerClipped",
                "containerFramed", "containerShadowless", "innerRounded", "innerSeparated", "legacyTransparent"])
            assert.equal(state[key], true, key);
        assert.equal(state.splitView, false);
        container.style["border-top-left-radius"] = "14px";
        assert.equal(read("inspect_rounded_page").containerRounded, false);
        container.style["overflow-x"] = "visible";
        assert.equal(read("inspect_rounded_page").containerClipped, false);
        container.style["border-right-width"] = "4px";
        assert.equal(read("inspect_rounded_page").containerFramed, false);
        container.style["box-shadow"] = "0px 0px 4px rgb(0, 0, 0)";
        assert.equal(read("inspect_rounded_page").containerShadowless, false);
        innerBrowser.style["border-top-left-radius"] = "9px";
        assert.equal(read("inspect_rounded_page").innerRounded, false);
        innerBrowser.style["border-top-width"] = "0px";
        assert.equal(read("inspect_rounded_page").innerSeparated, false);
        normalParent.classList.add("split-view-panel");
        assert.equal(read("inspect_rounded_page").splitView, true);
        normalParent.classList.remove("split-view-panel");
        applyRoundedGeometry(true);
        const secondTab = makeEl({selected:"", "aria-label":"Second"});
        g.tabs.push(secondTab);
        assert.equal(act("split_view_fixture"), true);
        state = read("split_view_fixture");
        assert.equal(state.splitView, true);
        state = read("inspect_rounded_page");
        assert.equal(state.splitView, true);
        for (const key of ["containerRounded", "containerClipped", "containerFramed",
                "containerShadowless", "innerRounded", "innerSeparated"])
            assert.equal(state[key], false, key);
        normalParent.classList.remove("split-view-panel");
        delete g.activeSplitView;
        g.tabs.pop();
        applyRoundedGeometry(true);
        assert.equal(act("rounded_page_off"), true);
        state = read("rounded_page_off");
        assert.equal(state.roundedEnabled, false);
        assert.equal(state.sheetLoaded, false);
        state = read("inspect_rounded_page");
        for (const key of ["containerRounded", "containerClipped", "containerFramed",
                "containerShadowless", "innerRounded", "innerSeparated"])
            assert.equal(state[key], false, key);
        tabbox.style.backgroundColor = "rgb(255, 255, 255)";
        panels.style.backgroundColor = "rgb(255, 255, 255)";

        state = read("inspect_content_surface");
        assert.equal(state.tabboxTransparent, false);
        assert.equal(state.panelsTransparent, false);
        assert.equal(state.containerOpaque, true);
        tabbox.style.backgroundColor = "rgba(0, 0, 0, 0)";
        panels.style.backgroundColor = "rgba(0, 0, 0, 0)";
        assert.equal(act("content_pendingpaint"), true);
        panels.style.backgroundImage = 'url("chrome://global/skin/icons/pendingpaint.png")';
        state = read("inspect_content_surface");
        for (const key of ["tabboxTransparent", "panelsTransparent", "containerOpaque", "pendingPaintImage"])
            assert.equal(state[key], true, key);
        container.style.backgroundColor = "rgba(32, 32, 32, 0.5)";
        assert.equal(read("inspect_content_surface").containerOpaque, false);
        container.style.backgroundColor = "rgb(32, 32, 32)";
        panels.style.backgroundImage = "none";
        assert.equal(read("inspect_content_surface").pendingPaintImage, false);
        const expectColor = (color, transparent, opaque) => {
            panels.style.backgroundColor = color;
            container.style.backgroundColor = color;
            state = read("inspect_content_surface");
            assert.equal(state.panelsTransparent, transparent, color + " transparent");
            assert.equal(state.containerOpaque, opaque, color + " opaque");
        };
        for (const color of ["rgba(255, 255, 255, 0)", "rgb(32 32 32 / 0)",
                "hsla(120, 50%, 50%, 0)", "color(srgb 1 1 1 / 0)",
                "color(srgb 0 0 0 / 0%)", "#ff000000", "#f000"])
            expectColor(color, true, false);
        for (const color of ["rgba(255, 255, 255, 0.5)", "rgb(32 32 32 / 0.5)",
                "hsla(120, 50%, 50%, 50%)", "color(srgb 1 1 1 / 50%)", "#ffffff80"])
            expectColor(color, false, false);
        for (const color of ["rgb(32 32 32 / 1)", "rgb(32, 32, 32)",
                "hsl(120, 50%, 50%)", "hsla(120, 50%, 50%, 1)",
                "color(srgb 1 1 1)", "color(srgb 1 1 1 / 100%)", "#fff", "#ffffffff"])
            expectColor(color, false, true);

        values["floorp.design.configs"] = "not-json";
        assert.equal(act("tabbar_multirow"), false);
        assert.equal(values["floorp.design.configs"], "not-json");
        delete values["floorp.design.configs"];
        assert.equal(act("lepton_fully_dark"), false);
        """
        subprocess.run(["node", "-e", js], input=json.dumps([browser.OBSERVE, browser.ACT]),
                       text=True, check=True, timeout=10)

    def test_capture_each_measured_step_and_never_apply_defaults_after_restart(self):
        events = []
        clients = []

        @contextmanager
        def launch():
            client = Mock()
            client.script.return_value = True
            clients.append(client)
            events.append("launch")
            try:
                yield client
            finally:
                events.append("quit")

        ctx = SimpleNamespace(launch=launch, capture=events.append)
        initial = dict(id="A", tabs=1, windows=1, selected=1, private=False, vertical=False,
                       page="blank", named=True, tablist=True)
        # Simulate a product selecting the wrong tab. The trace must retain
        # the measured value, even when the expected value differs.
        states = [dict(initial, tabs=2, selected=2),
                  dict(initial, id="B", tabs=2, selected=1),
                  dict(initial, id="C", tabs=2, selected=2)]
        steps = [step("tab_new", tabs=2, selected=2), step("restart", tabs=2, selected=2),
                 step("restart", tabs=2, selected=2)]
        with patch.object(browser, "state", return_value=initial), \
                patch.object(browser, "settled", side_effect=states):
            outcome = browser.run(ctx, steps)
        self.assertEqual(events, ["launch", "s0", "quit", "launch", "s1", "quit", "launch", "s2", "quit"])
        self.assertEqual(list(outcome), ["trace"])
        self.assertEqual(outcome["trace"][0], dict(op="tab_new", actual=steps[0]["expect"]))
        self.assertEqual(outcome["trace"][1]["actual"]["selected"], 1)
        self.assertEqual(outcome["trace"][2]["actual"]["selected"], 2)
        self.assertEqual(clients[0].script.call_args_list, [call(browser.INITIAL), call(browser.ACT, "tab_new")])
        for client in clients[1:]:
            client.script.assert_not_called()

    def test_forbidden_operations_fail_without_capturing_success(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        client.script.side_effect = [True, False]
        with patch.object(browser, "state", return_value=dict(id="A", tabs=1, page="blank")), \
                self.assertRaises(Mismatch):
            browser.run(ctx, [step("tab_close"), step("navigate_first")])
        ctx.capture.assert_not_called()
        ctx.launch.return_value.__exit__.assert_called_once()
        for op in ("window_close", "window_back"):
            with self.assertRaises(Mismatch):
                browser.switch_window(client, op, {"id": "A"}, ["A"])

    def test_navigation_requires_new_request_and_visible_document(self):
        ctx = SimpleNamespace(pages=SimpleNamespace(first="http://127.0.0.1/first", visits=[]))
        client = Mock()
        ctx.pages.visits.append(ctx.pages.first)
        with patch("browser._bind_start_tab"), self.assertRaisesRegex(Mismatch, "missing-loopback-request"):
            browser.navigate(ctx, client, "navigate_first")
        client.navigate.side_effect = ctx.pages.visits.append
        client.script.return_value = False
        with patch("browser._bind_start_tab"), self.assertRaisesRegex(Mismatch, "missing-loopback-document"):
            browser.navigate(ctx, client, "navigate_first")
        client.context.assert_called_with("chrome")


class WindowScenarios(unittest.TestCase):
    normal = dict(id="A", live=["A"], private=False, handles=["tab-A"], pages=["blank"], selected=1)
    private = dict(id="B", live=["A", "B"], private=True, handles=["tab-B"], pages=["blank"], selected=1)

    def test_open_back_and_close_follow_live_window_history(self):
        client = Mock()
        history = ["A"]
        # Back should promote B without discarding C. Closing B then selects C,
        # and closing C returns to A. Handles belong to each selected browser.
        for op, target, after in (
            ("window_new", "B", ["A", "B"]),
            ("window_private", "C", ["A", "B", "C"]),
            ("window_back", "B", ["A", "C", "B"]),
            ("window_close", "C", ["A", "C"]),
            ("window_close", "A", ["A"]),
        ):
            with self.subTest(op=op, target=target):
                before = history.copy()
                handle = "tab-" + target
                opening = op in ("window_new", "window_private")
                client.reset_mock()
                client.script.side_effect = (
                    ([before, None] if opening else []) + [[target, handle], target]
                    + ([True] if op == "window_close" else []))
                browser.switch_window(client, op, {"id": before[-1]}, history)
                self.assertEqual(history, after)
                scripts = client.script.call_args_list
                if opening:
                    self.assertEqual(scripts[1].args[1:], (op == "window_private",))
                self.assertEqual(scripts[2 if opening else 0].args[1:],
                                 (None, before) if opening else (target, []))
                client.assert_has_calls([call.context("content"), call.switch(handle),
                                         call.context("chrome"), call.script(browser.CHROME + "return id(w);")])
                client.switch.assert_called_once_with(handle)
                if op == "window_close":
                    self.assertEqual(scripts[-1].args[1:], (before[-1],))

    def test_limit_and_stale_history_fail_before_mutation(self):
        for op in ("window_new", "window_private", "window_back", "window_close"):
            with self.subTest(op=op):
                client = Mock()
                client.script.return_value = list("ABCD")
                history = ["A", "B"]
                opening = op in ("window_new", "window_private")
                reason = "window-limit" if opening else "missing-prior-window"
                with self.assertRaisesRegex(Mismatch, reason):
                    browser.switch_window(client, op, {"id": "D"}, history)
                self.assertEqual(client.script.call_count, int(opening))
                client.switch.assert_not_called()
                self.assertEqual(history, ["A", "B"])

    def test_wrong_target_never_closes_source_and_last_normal_cannot_close(self):
        for replies, reason in (
            ([["A", "tab-A"], "C"], "wrong-window-selected"),
            ([["A", "tab-A"], "A", False], "cannot-close-last-normal-window"),
        ):
            with self.subTest(reason=reason):
                client = Mock()
                client.script.side_effect = replies
                history = ["A", "B"]
                with self.assertRaisesRegex(Mismatch, reason):
                    browser.switch_window(client, "window_close", {"id": "B"}, history)
                self.assertEqual(client.script.call_count, len(replies))
                self.assertEqual(history, ["A", "B"])

    def test_missing_private_binding_never_reopens_or_records_success(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        client.script.side_effect = [True, ["A"], None, None, None]
        initial = dict(id="A", tabs=1, page="blank")
        with patch.object(browser, "window_snapshot", return_value=self.normal), \
                patch.object(browser, "state", return_value=initial), \
                patch.object(browser.time, "monotonic", side_effect=[0, 1, 2, 3, 4, 18]), \
                patch.object(browser.time, "sleep"), self.assertRaisesRegex(Mismatch, "missing-target-window"):
            browser.run(ctx, [step("window_private", windows=2, private=True), step("window_back")])
        self.assertEqual(client.script.call_count, 5)
        self.assertEqual(client.script.call_args_list[-2:], [call(client.script.call_args.args[0], None, ["A"])]*2)
        client.switch.assert_not_called()
        ctx.capture.assert_not_called()
        ctx.launch.return_value.__exit__.assert_called_once()

    def test_trace_waits_for_actual_window_count_without_exporting_handles(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        client.script.side_effect = [True, self.normal, ["A"], None, ["B", "tab-B"], "B",
                                     self.private, self.private, ["A", "tab-A"], "A", True, self.normal]
        initial = dict(id="A", tabs=1, selected=1, page="blank", windows=1, private=False, named=True, tablist=True)
        opened = dict(initial, id="B", windows=2, private=True)
        steps = [step("window_private", windows=2, private=True), step("window_close")]
        with patch.object(browser, "state", side_effect=[initial, initial, opened, opened, initial]), \
                patch.object(browser.time, "sleep"):
            trace = browser.run(ctx, steps)["trace"]
        self.assertEqual(trace, [
            dict(op="window_private", actual=steps[0]["expect"]),
            dict(op="window_close", actual=steps[1]["expect"]),
        ])
        self.assertEqual(ctx.capture.call_args_list, [call("s0"), call("s1")])

    def test_same_window_count_cannot_mask_replacement_or_changed_content(self):
        a = dict(self.normal, handles=["tab-A", "tab-X"], pages=["first", "last"])
        back = dict(a, live=["A", "B"])
        saved = {}
        browser.check_window("window_private", a, self.private, ("B", "tab-B"), saved)
        self.assertEqual(saved, {"A": a})
        for op, before, after, target, reason in (
            ("window_private", a, dict(self.private, private=False), ("B", "tab-B"), "wrong-new-window"),
            ("window_new", a, self.private, ("B", "tab-B"), "wrong-new-window"),
            ("window_back", self.private, back, ("A", "wrong-tab"), "wrong-window-content"),
            ("window_back", self.private, back, ("C", "tab-A"), "wrong-window-content"),
            ("window_back", self.private, dict(back, selected=2), ("A", "tab-X"), "prior-window-content-changed"),
            ("window_back", self.private, dict(back, pages=["first", "blank"]),
             ("A", "tab-A"), "prior-window-content-changed"),
            ("window_back", self.private, dict(back, handles=["tab-A", "tab-Y"]),
             ("A", "tab-A"), "prior-window-content-changed"),
            ("window_back", self.private, dict(back, private=True), ("A", "tab-A"), "prior-window-content-changed"),
            ("window_back", self.private, dict(back, live=["A", "C"]), ("A", "tab-A"), "unexpected-window-set"),
            ("window_close", dict(self.private, live=["A", "B", "C"]), back,
             ("A", "tab-A"), "unexpected-window-set"),
        ):
            with self.subTest(op=op, after=after, target=target), self.assertRaisesRegex(Mismatch, reason):
                browser.check_window(op, before, after, target, saved)
            self.assertEqual(saved, {"A": a})
        browser.check_window("window_back", self.private, back, ("A", "tab-A"), saved)
        browser.check_window("window_back", back, self.private, ("B", "tab-B"), saved)
        browser.check_window("window_close", self.private, a, ("A", "tab-A"), saved)
        self.assertNotIn("B", saved)

    def test_wrong_privacy_stops_before_capture_even_if_design_predicts_it(self):
        ctx = MagicMock()
        client = ctx.launch.return_value.__enter__.return_value
        client.script.side_effect = [True, self.normal, ["A"], None, ["B", "tab-B"], "B",
                                     dict(self.private, private=False)]
        initial = dict(id="A", tabs=1, selected=1, page="blank", windows=1, private=False, named=True, tablist=True)
        with patch.object(browser, "state", side_effect=[initial, dict(initial, id="B", windows=2)]), \
                self.assertRaisesRegex(Mismatch, "wrong-new-window"):
            browser.run(ctx, [step("window_private", windows=2, private=False), step("window_back")])
        ctx.capture.assert_not_called()
        ctx.launch.return_value.__exit__.assert_called_once()

    def test_snapshot_rejects_selection_races_and_ambiguous_ids(self):
        client, ctx = Mock(), Mock()
        observed = dict(id="A", windows=1, tabs=1, selected=1, private=False, page="blank")
        for change in (dict(id="B"), dict(live=["B"]), dict(live=["A", "A"]),
                       dict(private=True), dict(handles=[None]), dict(selected=0), dict(pages=["last"])):
            client.script.return_value = dict(self.normal, **change)
            with self.subTest(change=change), self.assertRaisesRegex(Mismatch, "window-state-changed"):
                browser.window_snapshot(ctx, client, observed)
        client.script.return_value = dict(self.normal, handles=["tab-A"]*2, pages=["blank"]*2)
        with self.assertRaisesRegex(Mismatch, "window-state-changed"):
            browser.window_snapshot(ctx, client, dict(observed, tabs=2))

    def test_chrome_scripts_bind_unique_ready_selected_browser_and_guard_close(self):
        # Execute the actual chrome snippets against synthetic Gecko objects.
        # A mock returning False alone would not catch deleting the native guard.
        client = Mock()
        client.script.side_effect = [["A"], None, ["B", "tab-B"], "B", ["A", "tab-A"], "A", True]
        history = ["A"]
        browser.switch_window(client, "window_private", {"id": "A"}, history)
        browser.switch_window(client, "window_close", {"id": "B"}, history)
        client.script.side_effect = None
        client.script.return_value = self.normal
        ctx = SimpleNamespace(pages=SimpleNamespace(first="loopback-first", last="loopback-last"))
        browser.window_snapshot(ctx, client, dict(id="A", windows=1, tabs=1, selected=1, private=False, page="blank"))
        scripts = [c.args for c in client.script.call_args_list]
        js = """
        const assert = require("node:assert/strict");
        const scripts = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const closed = [], opened = [];
        const win = (id, priv) => ({
            browsingContext:{id}, private:priv, gBrowserInit:{delayedStartupFinished:true},
            gBrowser:{selectedBrowser:{handle:"tab-"+id}},
            OpenBrowserWindow: options => opened.push(options),
            BrowserCommands:{tryToCloseWindow: () => closed.push(id)}
        });
        const a = win("A", false), b = win("B", true), c = win("C", false);
        const live = [a];
        const window = {wrappedJSObject:a};
        const Services = {wm:{getEnumerator: () => live}};
        const ChromeUtils = {importESModule: () => ({
            PrivateBrowsingUtils:{isWindowPrivate: w => w.private},
            NavigableManager:{getIdForBrowser: browser => browser.handle}
        })};
        function run(i) {
            const [source, ...args] = scripts[i];
            return Function("window", "Services", "ChromeUtils",
                "return function(){"+source+"}")(window, Services, ChromeUtils)(...args);
        }
        assert.deepEqual(run(0), ["A"]);
        run(1);
        assert.deepEqual(opened, [{private:true}]);
        assert.equal(run(2), null);
        live.push(b, c);
        assert.equal(run(2), null);
        live.pop();
        b.gBrowserInit.delayedStartupFinished = false;
        assert.equal(run(2), null);
        b.gBrowserInit.delayedStartupFinished = true;
        assert.deepEqual(run(2), ["B", "tab-B"]);
        window.wrappedJSObject = b;
        assert.equal(run(3), "B");
        assert.deepEqual(run(4), ["A", "tab-A"]);
        assert.equal(run(6), false); // the close source is still active
        window.wrappedJSObject = a;
        assert.equal(run(5), "A");
        a.private = true;
        b.private = false;
        assert.equal(run(6), false); // B is the only normal window
        assert.deepEqual(closed, []);
        live.push(c);
        assert.equal(run(6), true);
        assert.deepEqual(closed, ["B"]);
        a.gBrowser.tabs = ["loopback-last", "about:blank", "loopback-first", "unknown"].map(
            (spec, index) => ({linkedBrowser:{handle:"tab-"+index, currentURI:{spec}}}));
        a.gBrowser.selectedTab = a.gBrowser.tabs[2];
        assert.deepEqual(run(7), {
            id:"A", live:["A", "B", "C"], private:true, selected:3,
            handles:["tab-0", "tab-1", "tab-2", "tab-3"], pages:["last", "blank", "first", "other"]
        });
        a.gBrowser.tabs[1].closing = true;
        assert.equal(run(7), null);
        """
        subprocess.run(["node", "-e", js], input=json.dumps(scripts), text=True, check=True, timeout=10)
