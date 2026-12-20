# SPDX-License-Identifier: MPL-2.0
"""Offline control-flow checks. These do not supply product observations."""
from contextlib import contextmanager
from copy import deepcopy
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import auto_layout as layout
from contract import CHECKPOINTS, CHECKPOINT_VIEWS
from settings_ui import Mismatch


class LayoutTest(unittest.TestCase):
    def test_restored_panes_include_selected_address_and_live_pane_order(self):
        ui = Mock()
        ui.js.return_value = ["Right", "Left"]
        self.assertEqual(layout._inspect_panes(ui), ["Right", "Left"])
        self.assertEqual([c[0] for c in ui.mock_calls], ["select", "reveal_url", "wait", "js", "snap"])
        ui.select.assert_called_once_with(3, "Left")
        ui.reveal_url.assert_called_once_with("Left")
        ui.snap.assert_called_once_with("panes")
        for check in ("active===tabs[3]", "w.gURLBar.untrimmedValue===url(active)",
                      "visible(t.linkedBrowser)", ".right <= tabs[4]"):
            self.assertIn(check, ui.wait.call_args.args[1])

    def test_unverified_restored_address_blocks_before_capture(self):
        ui = Mock()
        ui.reveal_url.side_effect = Mismatch("selected-location")
        with self.assertRaisesRegex(Mismatch, "selected-location"):
            layout._inspect_panes(ui)
        ui.snap.assert_not_called()
        ui.select.assert_called_once_with(3, "Left")

    def test_only_windows_archive_has_a_nonempty_offline_start_document(self):
        with patch.object(layout.platform, "system", return_value="Windows"):
            prefs = layout._prefs("workspaces.archive-history")
            self.assertEqual(prefs["browser.startup.homepage"], "about:robots")
            self.assertEqual(prefs["browser.startup.page"], 1)
            for other in ("workspaces.reopen-layout", "workspaces.restored-sidebar-workspaces"):
                self.assertNotIn("browser.startup.homepage", layout._prefs(other))
        with patch.object(layout.platform, "system", return_value="Darwin"):
            self.assertNotIn("browser.startup.homepage", layout._prefs("workspaces.archive-history"))

    def test_sidebar_waits_for_attributed_starter_before_any_input(self):
        ui = Mock()
        ui.ctx.key = "workspaces.restored-sidebar-workspaces"
        ui.wait.side_effect = Mismatch("expected-empty-workspace")
        with self.assertRaisesRegex(Mismatch, "expected-empty-workspace"):
            layout.UI.replace_start(ui, "First")
        ui.wait.assert_called_once_with("expected-empty-workspace", layout._ARCHIVE_EMPTY)
        ui.add.assert_not_called()
        ui.js.assert_not_called()

    def test_archive_fixture_needs_one_active_attributed_document(self):
        js = """
        const assert = require("node:assert/strict");
        const check = (change = {}) => {
            const current=()=>"A", ready=()=>!change.busy, name=()=>null, url=()=>"about:blank";
            const active={hasAttribute:()=>false, getAttribute:()=>"{A}",
                linkedBrowser:{isConnected:true,browsingContext:{isActive:true,
                    currentWindowGlobal:{isCurrentGlobal:true}}}, ...change};
            const strip=[change.other ? {} : active];
            return !!(""" + layout._ARCHIVE_EMPTY + """);
        };
        assert.equal(check(),true);
        for (const fault of [{busy:true},{other:true},{hasAttribute:()=>true},{getAttribute:()=>"B"},
            {linkedBrowser:{isConnected:false}},{linkedBrowser:{isConnected:true,browsingContext:{isActive:false}}},
            {linkedBrowser:{isConnected:true,browsingContext:{isActive:true,currentWindowGlobal:{isCurrentGlobal:false}}}}])
            assert.equal(check(fault),false);
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_busy_tab_reports_only_fixed_categories_without_repeating_add(self):
        for detail, hit, expected in [("pending", False, "busy-pending-unvisited"),
                                      ("current", True, "busy-current-visited"),
                                      ("private text", True, "busy")]:
            ui = layout.UI.__new__(layout.UI)
            ui.urls = {"Other": "http://localhost/other"}
            ui.ctx = SimpleNamespace(pages=SimpleNamespace(visits=list(ui.urls.values()) if hit else []))
            ui.js = Mock(side_effect=[None, False, "busy", detail])
            with patch.object(layout.time, "monotonic", side_effect=[0, 1, 15]), \
                    patch.object(layout.time, "sleep"), \
                    self.assertRaisesRegex(Mismatch, "^add-selected-page-Other-" + expected + "$"):
                ui.add("Other")
            self.assertEqual(sum("g.addTab(" in c.args[0] for c in ui.js.call_args_list), 1)

    def test_sidebar_waits_for_attributed_visible_tab_before_add(self):
        ctx = SimpleNamespace(key="workspaces.restored-sidebar-workspaces",
                              pages=SimpleNamespace(first="http://localhost/first"))
        client = Mock()
        client.script.side_effect = [True, False, True]
        with patch.object(layout.time, "sleep") as sleep:
            layout.UI(ctx, client)
        sleep.assert_called_once_with(.12)
        script = client.script.call_args.args[0]
        self.assertIn(layout._INITIAL_WORKSPACE, script)
        self.assertIn(layout._SIDEBAR_READY, script)
        self.assertNotIn("g.addTab(", script)
        js = """
        const assert = require("node:assert/strict");
        const current = () => "A", button = () => ({id:"workspace-A"}), w = {workspacesFuncs:{}};
        function check(id, rail=true, shown=true, loaded=true) {
            const active={getAttribute:key=>key==="floorpWorkspaceId" ? id : null};
            const vertical=()=>rail, strip=shown?[active]:[], ready=()=>loaded;
            return !!(""" + layout._INITIAL_WORKSPACE + " && " + layout._SIDEBAR_READY + """);
        }
        assert.equal(check("A"),true);
        assert.equal(check("{A}"),true);
        for (const args of [[null],["B"],["A",false],["A",true,false],["A",true,true,false]])
            assert.equal(check(...args),false);
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_added_page_failure_states(self):
        js = """
        const assert = require("node:assert/strict");
        const name=t=>t.page;
        const good={linkedPanel:"panel",page:"First",label:"First",hasAttribute:()=>false,
                    linkedBrowser:{webProgress:{isLoadingDocument:false},browsingContext:{currentWindowGlobal:{isCurrentGlobal:true}}}};
        function check(active, title, tabs=[active]) {
        """ + layout._ADD_FAILURE + """
        }
        assert.equal(check({}, "First"), "unlinked");
        assert.equal(check({...good,hasAttribute:key=>key==="busy"}, "First"), "busy");
        assert.equal(check({...good,linkedBrowser:{webProgress:{isLoadingDocument:true}}}, "First"), "loading");
        assert.equal(check({...good,linkedBrowser:{webProgress:{isLoadingDocument:false}}},"First"),"no-current-document");
        const other={...good,page:"Other"};
        assert.equal(check(other, "First", [other,good]), "target-in-background");
        assert.equal(check(other, "First"), "wrong-url");
        assert.equal(check({...good,label:"Other"}, "First"), "wrong-label");
        assert.equal(check(good, "First"), "ready-after-timeout");
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_add_timeout_never_retries_or_accepts_late_success(self):
        for state, reason in (("wrong-label", "wrong-label"), ("ready-after-timeout", "ready-after-timeout"),
                              ("private text", "unknown"), (RuntimeError("private path"), "unknown")):
            ui = layout.UI.__new__(layout.UI)
            ui.urls = {"First": "http://localhost/first"}
            ui.js = Mock(side_effect=[None, False, state])
            with self.subTest(state=state), patch.object(layout.time, "monotonic", side_effect=[0, 1, 15]), \
                    patch.object(layout.time, "sleep"), \
                    self.assertRaisesRegex(Mismatch, "^add-selected-page-First-" + reason + "$"):
                ui.add("First")
            self.assertEqual(sum("g.addTab(" in c.args[0] for c in ui.js.call_args_list), 1)
            ui.js.assert_called_with(layout._ADD_FAILURE, "First")

    def test_context_command_requires_open_menu_and_enabled_member(self):
        helpers = layout._CHROME.split("mac=Services", 1)[1].split("archivePopup=", 1)[0]
        js = """
        const assert=require("node:assert/strict");
        const visible=item=>item.visible;
        function check(Services,popup,item) {
            const mac=Services""" + helpers + """ result=selectable(popup,item);
            return result;
        }
        for (const OS of ["Darwin","WINNT","Linux"]) {
            const services={appinfo:{OS}}, popup={state:"open",contains:x=>x.member};
            const good={visible:true,member:true};
            assert.equal(check(services,popup,good),true);
            assert.equal(check(services,popup,{...good, visible:false}),OS==="Darwin");
            for (const flags of [{disabled:true},{hidden:true},{collapsed:true},{member:false}])
                assert.equal(check(services,popup,{...good,...flags}),false);
            assert.equal(check(services,{...popup,state:"closed"},good),false);
        }
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_reject_unknown_before_startup(self):
        with self.assertRaisesRegex(Mismatch, "unknown-layout-case"):
            layout.run(SimpleNamespace(key="other"))

    def test_sidebar_clean_exit_uses_only_open_current_entries_and_selected_tab(self):
        ctx = SimpleNamespace(profile=Path("isolated"), pages=SimpleNamespace(first="a", last="b", other="c"))
        tabs = [{"entries": [{"url": url}, {"url": "old"}], "index": 1} for url in "acb"]
        win = {"tabs": tabs, "selected": 3}
        with patch.object(layout.browser, "_session_bytes", return_value=b"clean") as read, \
                patch.object(layout.browser.session, "decode", return_value={"windows": [win]}) as decode:
            layout._check_sidebar_session(ctx)
            read.assert_called_once_with(ctx.profile / "sessionstore.jsonlz4")
            decode.assert_called_once_with(b"clean")
            for change, label in (
                ({"selected": 1}, "selection"),
                ({"selected": 0}, "selection"),
                ({"selected": 3.0}, "selection"),
                ({"tabs": tabs[:2]}, "tab-count"),
                ({"tabs": tabs[::-1]}, "pages"),
                ({"tabs": [tabs[0], tabs[0], tabs[2]]}, "pages"),
                ({"tabs": [*tabs[:2], dict(tabs[2], index=2)]}, "pages"),
                ({"tabs": [*tabs[:2], dict(tabs[2], index=True)]}, "history"),
            ):
                decode.return_value = {"windows": [win | change], "_closedWindows": [win]}
                with self.subTest(change=change), self.assertRaisesRegex(Mismatch, "^sidebar-saved-" + label + "$"):
                    layout._check_sidebar_session(ctx)
            decode.side_effect = ValueError("private data")
            with self.assertRaisesRegex(Mismatch, "^sidebar-invalid-session$"):
                layout._check_sidebar_session(ctx)

    def test_invalid_sidebar_session_stops_before_restart(self):
        ctx = SimpleNamespace(key="workspaces.restored-sidebar-workspaces", prefs={}, launch=Mock())
        ctx.launch.return_value = unittest.mock.MagicMock()
        with patch.object(layout, "UI") as ui, patch.object(layout, "_check_sidebar_session",
                side_effect=Mismatch("sidebar-saved-selection")):
            ui.return_value.rail.return_value = {"tabs": ["First", "Last"]}
            with self.assertRaisesRegex(Mismatch, "sidebar-saved-selection"):
                layout.run(ctx)
        ctx.launch.assert_called_once_with()
        ctx.launch.return_value.__exit__.assert_called_once_with(None, None, None)

    def test_no_workspace_and_rail_pref_replay_on_restart(self):
        key = "workspaces.restored-sidebar-workspaces"
        ctx = SimpleNamespace(key=key, prefs={"marionette.port": 1234})
        attempts = []

        @contextmanager
        def launch():
            attempts.append(deepcopy(ctx.prefs))
            yield Mock()

        ctx.launch = launch
        first, second = Mock(), Mock()
        first.rail.return_value = dict(tabs=["First", "Last"])
        second.rail.return_value = dict(tabs=["First", "Last"], vertical=True, selected="Last")
        second.select.side_effect = ["First", "Last"]
        second.selected.side_effect = ["Last", "Other", "Last", "Closed"]
        second.closed.side_effect = [1, 1, 0]
        second.bookmarks.side_effect = lambda label: bookmarks(second, label)
        second.js.side_effect = [True, True, 1]
        a = second.rail.return_value
        b = dict(tabs=["Other"], selected="Other", vertical=True)
        second.rail.side_effect = [a]*3 + [b]*4 + [a]*5
        bookmarks = layout.UI.bookmarks
        with patch.object(layout, "UI", side_effect=[first, second]), patch.object(layout.time, "sleep"), \
                patch.object(layout, "_check_sidebar_session") as check:
            self.assertEqual(layout.run(ctx)["stages"], CHECKPOINTS[key])
        check.assert_called_once_with(ctx)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0]["browser.startup.page"], 3)
        self.assertEqual(attempts[1], {"marionette.port": 1234})
        store = json.loads(attempts[0]["floorp.workspaces.v4.store"])
        self.assertEqual([row["name"] for _, row in store["data"]], ["A", "B"])
        self.assertEqual([c.args[0] for c in second.snap.call_args_list],
                         CHECKPOINT_VIEWS[key].split() + ["contact"])

    def test_bad_stages_cannot_qualify(self):
        for key, method, observations in (
            ("workspaces.reopen-layout", "_layout",
             [dict(restored_labels=[]), dict(hidden=["Two"]), dict(visible_panes=["Right", "Left"])]),
            ("workspaces.archive-history", "_archive",
             [dict(remaining=["B"]), dict(selected=2), dict(forward=[True]*6), dict(containers=[1]*6)]),
        ):
            for delta in observations:
                ctx = SimpleNamespace(key=key, prefs={}, launch=unittest.mock.MagicMock())
                with self.subTest(key=key, delta=delta), patch.object(layout, "UI"), \
                        patch.object(layout, method, return_value=dict(CHECKPOINTS[key], **delta)), \
                        self.assertRaisesRegex(Mismatch, "incorrect-workspace-observations"):
                    layout.run(ctx)
                ctx.launch.assert_called_once()

    def test_missing_control_does_not_repeat_click(self):
        ui = layout.UI.__new__(layout.UI)
        ui.js = Mock(return_value=False)
        with patch.object(layout.time, "monotonic", side_effect=[0, 1, 16]), \
                patch.object(layout.time, "sleep"), self.assertRaisesRegex(Mismatch, "missing-layout-control"):
            ui.click("#workspacesRestoreWorkspaceButton")
        ui.js.assert_called_once()
        self.assertNotIn(".click()", ui.js.call_args.args[0])

    def test_failed_history_flush_stops_before_archiving(self):
        ui = Mock()
        ui.client.command.return_value = {"value": False}
        with self.assertRaisesRegex(Mismatch, "container-flush"):
            layout._flush(ui)
        ui.client.command.assert_called_once()
        ui.click.assert_not_called()

    def test_flush_requires_the_same_tab_and_live_loader_until_completion(self):
        ui = Mock()
        ui.client.command.return_value = {"value": True}
        layout._flush(ui)
        script = ui.client.command.call_args.args[1]["script"]
        js = """
        import assert from "node:assert/strict";
        import {getEventListeners} from "node:events";
        const execute=new Function("window", "return function(){" + process.argv[1] + "}");
        for (const fault of ["missing", "rejected", "false", "tab", "return", "browser", "loader", "ok"]) {
            const browser={frameLoader:fault==="missing" ? null : {}};
            const tab={linkedPanel:"test",linkedBrowser:browser};
            const tabContainer=new EventTarget();
            const gb={selectedBrowser:browser,selectedTab:tab,tabContainer};
            let calls=0;
            global.ChromeUtils={importESModule:()=>({TabStateFlusher:{flush:async b=>{
                calls++;
                assert.equal(b,browser);
                if (fault==="rejected") throw Error("test");
                if (fault==="tab") gb.selectedTab={};
                if (fault==="return") tabContainer.dispatchEvent(new Event("TabSelect"));
                if (fault==="browser") gb.selectedBrowser={};
                if (fault==="loader") browser.frameLoader={};
                if (fault==="false") return false;
            }}})};
            const result=await new Promise(done=>execute({wrappedJSObject:{gBrowser:gb}})(done));
            assert.equal(result,fault==="ok");
            assert.deepEqual(getEventListeners(tabContainer,"TabSelect"),[]);
            assert.equal(calls,fault==="missing"?0:1);
        }
        """
        subprocess.run(["node", "--input-type=module", "-e", js, script],
                       check=True, timeout=10)

    def test_expanding_group_requires_stable_hit_before_single_click(self):
        ui = layout.UI.__new__(layout.UI)
        ui.client = Mock()
        moving = [460, 20, 410, 0, 100, 40]
        settled = [710, 20, 610, 0, 200, 40]
        # An intercepted hit between two identical rectangles breaks stability.
        ui.js = Mock(side_effect=[moving, settled, None, settled, settled])
        ui.wait = Mock()
        ui.selected = Mock(return_value="Left")
        with patch.object(layout.time, "sleep"):
            self.assertEqual(ui.select(3, "Left"), "Left")
        self.assertEqual(ui.js.call_count, 5)
        self.assertTrue(all(c.args[1:] == (3, "Left") for c in ui.js.call_args_list))
        ui.client.command.assert_called_once()
        command, payload = ui.client.command.call_args.args
        self.assertEqual(command, "WebDriver:PerformActions")
        actions = payload["actions"][0]["actions"]
        self.assertEqual([a["type"] for a in actions], ["pointerMove", "pointerDown", "pointerUp"])
        self.assertEqual([actions[0]["x"], actions[0]["y"]], settled[:2])
        ui.wait.assert_called_once_with("tab-not-selected", "strip[arguments[1]]===active", 3)
        ui.selected.assert_called_once_with("Left")

    def test_moving_tab_never_receives_click(self):
        ui = layout.UI.__new__(layout.UI)
        ui.client = Mock()
        ui.js = Mock(side_effect=[[460, 20, 410, 0, 100, 40], [460, 20, 400, 0, 120, 40]])
        with patch.object(layout.time, "monotonic", side_effect=[0, 1, 2, 16]), \
                patch.object(layout.time, "sleep"), self.assertRaisesRegex(Mismatch, "unstable-tab-target"):
            ui.select(3, "Left")
        ui.client.command.assert_not_called()

    def test_archive_resize_requires_history_and_first_container(self):
        for wide, width in ((False, 960), (True, 1200)):
            with self.subTest(wide=wide), patch.object(layout, "_history") as history:
                ui = Mock()
                ui.js.return_value = True
                layout._archive_width(ui, wide=wide)
                ui.client.command.assert_called_once_with("WebDriver:SetWindowRect", {"width": width, "height": 840})
                self.assertIs(ui.wait.call_args.args[-1], wide)
                history.assert_called_once_with(ui, 2, "wide" if wide else "compact")
                ui.js.return_value = False
                with self.assertRaisesRegex(Mismatch, "archive-selection-changed"):
                    layout._archive_width(ui, wide=wide)
                ui.select.assert_not_called()
                ui.snap.assert_not_called()
