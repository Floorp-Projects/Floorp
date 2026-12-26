# SPDX-License-Identifier: MPL-2.0
"""Isolated state checks and synthetic bridge responses only. No native edits."""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import auto_apps as apps
import contract
import pwa


def validate(key, stages):
    return contract.check_stages(key, json.loads(contract.canonical(stages), object_pairs_hook=tuple))


class TwoWindows(unittest.TestCase):
    def test_seed_requires_exact_success_and_all_four_server_visits(self):
        urls = ["http://localhost/" + name for name in ("first", "last", "one", "two")]
        client = Mock()
        client.command.return_value = {"value": True}
        apps.seed_windows(client, SimpleNamespace(visits=urls[::-1]), urls)
        client.command.assert_called_once_with("WebDriver:ExecuteAsyncScript",
                                               {"args": [urls], "script": apps.WINDOW_SEED})
        for i, name in enumerate(("first", "last", "one", "two")):
            client.reset_mock()
            visits = urls[:i] + urls[i+1:] + [urls[(i+1) % 4]]
            with self.subTest(name=name), self.assertRaisesRegex(
                    apps.Mismatch, "^two-window-seed-missing-" + name + "$"):
                apps.seed_windows(client, SimpleNamespace(visits=visits), urls)
            client.command.assert_called_once()

    def test_seed_failure_labels_are_bounded_and_precede_missing_visits(self):
        urls = ["http://localhost/" + name for name in ("first", "last", "one", "two")]
        stages = [window + "-" + action for window in ("a", "b")
                  for action in ("startup", "add", "select", "load-0", "load-1", "remove")] + ["b-open"]
        for value in [*stages, "a-open", "a-load-2", "private path", "b-open\n", 1, False, None, [], {}]:
            client = Mock()
            client.command.return_value = {"value": value}
            with self.subTest(value=value), self.assertRaises(apps.Mismatch) as exc:
                apps.seed_windows(client, SimpleNamespace(visits=[]), urls)
            self.assertEqual(str(exc.exception), "two-window-seed-" + (value if value in stages else "invalid"))
            client.command.assert_called_once()

    def test_seed_waits_for_document_and_both_titles_without_repeating_operations(self):
        js = """
        const assert = require("node:assert/strict");
        const seed = new Function(""" + json.dumps(apps.WINDOW_SEED) + """);
        const titles = ["First", "Last", "One", "Two"];
        const urls = titles.map(x => "http://localhost/" + x.toLowerCase());
        globalThis.Services = {scriptSecurityManager:{getSystemPrincipal:()=>({})}};
        async function exercise(failure) {
            const adds = [], removes = [], selections = [], early = [];
            let opens = 0, ticks = 0;
            const current = {isCurrentGlobal:true};
            function tab(url) {
                const title = titles[urls.indexOf(url)] || "New Tab";
                return {label:title, linkedPanel:"panel", hidden:false, closing:false,
                    hasAttribute:name=>name==="pending" && failure==="pending" && url===urls[2],
                    linkedBrowser:{isConnected:true,currentURI:{spec:url},contentTitle:title,
                        browsingContext:{currentWindowGlobal:current,isActive:false},
                        webProgress:{isLoadingDocument:false}}};
            }
            function makeWindow(id) {
                const starter = tab("about:blank");
                let selected = starter;
                starter.linkedBrowser.browsingContext.isActive = true;
                const g = {
                    tabs:[starter],
                    get selectedBrowser(){return selected.linkedBrowser},
                    get selectedTab(){return selected},
                    set selectedTab(t){
                        selected.linkedBrowser.browsingContext.isActive=false;
                        selected=t;
                        t.linkedBrowser.browsingContext.isActive=true;
                        selections.push(t.label);
                    },
                    addTab(url) {
                        if (!starter.linkedBrowser.browsingContext.currentWindowGlobal) early.push("add");
                        adds.push(url);
                        const t = tab(url);
                        if (url===urls[0]) t.linkedBrowser.contentTitle="";
                        if (failure==="label" && url===urls[3]) t.label="Loading";
                        this.tabs.push(t);
                        return t;
                    },
                    removeTab(t) {
                        if (t!==starter || this.tabs.some(x=>!x.linkedBrowser.contentTitle)) early.push("remove");
                        removes.push(id);
                        this.tabs.splice(this.tabs.indexOf(t),1);
                    }
                };
                return {gBrowser:g, gBrowserInit:{delayedStartupFinished:true}};
            }
            const a=makeWindow("a"), b=makeWindow("b");
            const initial=a.gBrowser.selectedBrowser.browsingContext;
            initial.currentWindowGlobal=null;
            a.OpenBrowserWindow=()=>{
                opens++;
                if (failure==="open") throw Error("private details");
                return b;
            };
            a.setTimeout=b.setTimeout=(callback,ms)=>{
                assert.equal(ms,100);
                ticks++;
                if (failure!=="startup") initial.currentWindowGlobal=current;
                const first=a.gBrowser.tabs.find(t=>t.label==="First");
                if (first) first.linkedBrowser.contentTitle="First";
                queueMicrotask(callback);
            };
            globalThis.window={wrappedJSObject:a};
            const result=await new Promise(done=>seed(urls,done));
            assert.deepEqual(early,[]);
            if (failure==="startup") {
                assert.equal(result,"a-startup");
                assert.ok(ticks>=99 && ticks<=100);
                assert.deepEqual(adds,[]);
                assert.equal(opens,0);
                return;
            }
            assert.equal(opens,1);
            if (failure==="open") {
                assert.equal(result,"b-open");
                assert.deepEqual(adds,urls.slice(0,2));
                return;
            }
            assert.deepEqual(adds,urls);
            assert.deepEqual(selections,["Last","One"]);
            if (failure==="pending" || failure==="label") {
                assert.equal(result,failure==="pending" ? "b-load-0" : "b-load-1");
                assert.deepEqual(removes,["a"]);
                assert.ok(ticks>=101 && ticks<=102);
            } else {
                assert.equal(result,true);
                assert.deepEqual(removes,["a","b"]);
            }
        }
        // An unresolved Promise alone would let Node exit successfully.
        process.exitCode=1;
        (async()=>{
            for (const failure of [null,"startup","open","pending","label"]) await exercise(failure);
            process.exitCode=0;
        })().catch(error=>{console.error(error);process.exitCode=1});
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def test_compact_mac_window_keeps_width_and_right_aligns_menu(self):
        client = Mock()
        with patch.object(apps.platform, "system", return_value="Darwin"):
            client.script.return_value = [0, 1440]
            apps.viewport(client, 880)
            client.command.assert_called_once_with("WebDriver:SetWindowRect", {"width": 880, "height": 940, "x": 560})
            client.script.return_value = [0, 720]
            with self.assertRaisesRegex(apps.Mismatch, "unexpected-guest-screen"):
                apps.viewport(client, 880)
            client.command.assert_called_once()

    def test_verify_selection_in_both_geometries_before_capture(self):
        pages = SimpleNamespace(first="http://localhost/first", last="http://localhost/last")
        for stage, width in [("before", 920), ("after", 1140)]:
            client, ctx = Mock(), Mock()
            client.script.side_effect = ["a", pages.last, True, "b", "http://localhost/one", True]
            apps.capture_windows(ctx, client, stage, pages)
            self.assertEqual([c.args[1]["width"] for c in client.command.call_args_list], [width]*2)
            self.assertEqual([c.args[0] for c in ctx.capture.call_args_list], [stage, stage+"_b"])


    def test_quit_state_requires_exact_selected_entries_and_window_membership(self):
        key = "common.two-window-restart"
        pages = SimpleNamespace(first="http://127.0.0.1:9090/token/first")

        def tab(name):
            return dict(entries=[dict(url=pages.first[:-5] + name.lower(), title=name)], index=1)

        a = dict(tabs=[tab("First"), tab("Last")], selected=2)
        b = dict(tabs=[tab("One"), tab("Two")], selected=1)
        rows = apps.saved_windows(dict(windows=[b, a]), pages)
        validate(key, dict(before=rows, after=rows, windows=len(rows)))
        for windows in ([a], [a, b, b], [dict(a, selected=1), b], [a, a],
                        [dict(a, tabs=a["tabs"][::-1]), b], [dict(a, tabs=[tab("Other"), tab("Last")]), b],
                        [dict(a, tabs=[tab("First"), tab("Last"), tab("One")]), b],
                        [dict(a, tabs=[tab("First"), tab("Two")]), dict(b, tabs=[tab("One"), tab("Last")])]):
            with self.subTest(windows=windows), self.assertRaises(ValueError):
                validate(key, dict(before=rows, after=apps.saved_windows(dict(windows=windows), pages),
                                   windows=len(windows)))
        for broken in (dict(a, selected=True), dict(a, selected=0), dict(a, isPrivate=True),
                       dict(a, isPopup=True), dict(a, tabs=[dict(tab("First"), hidden=True), tab("Last")])):
            with self.assertRaises(apps.Mismatch):
                apps.saved_windows(dict(windows=[broken, b]), pages)
        b["tabs"][0]["entries"][0]["url"] += "?foreign"
        self.assertIsNone(apps.saved_windows(dict(windows=[a, b]), pages))


class WebApps(unittest.TestCase):
    def setUp(self):
        self.profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = self.profile / "ssb" / "ssb.json"
        self.pages = SimpleNamespace(first="http://127.0.0.1:9090/token/first", visits=[])

    @patch("auto_apps.platform.system", return_value="Windows")
    def test_management_profiles_set_offline_home_before_launch(self, system):
        for key in ("pwa.confirm-removal", "pwa.reset-deleted-container"):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmp:
                ctx = SimpleNamespace(key=key, isolated_guest=True, prefs={}, pages=self.pages,
                                      profile=Path(tmp), launch=Mock(side_effect=apps.Mismatch("stop")))
                with self.assertRaisesRegex(apps.Mismatch, "^stop$"):
                    apps.run(ctx)
                ctx.launch.assert_called_once_with()
                self.assertEqual(ctx.prefs["browser.startup.homepage"], self.pages.first)
                self.assertEqual(ctx.prefs["browser.startup.page"], 1)
                self.assertIs(ctx.prefs["floorp.browser.ssb.enabled"], True)

    @patch("auto_apps.platform.system", return_value="Windows")
    @patch("browser._bind_settings_tab")
    def test_starter_requires_binding_real_document_request_and_experiment(self, bind, system):
        ctx = SimpleNamespace(pages=self.pages)
        client = Mock()
        bind.side_effect = apps.Mismatch("missing-idle-start-tab-no-document-remote")
        with self.assertRaisesRegex(apps.Mismatch, "^missing-idle-start-tab-no-document-remote$"):
            apps.start_settings(ctx, client)
        client.script.assert_not_called()
        bind.side_effect = None
        for document, visits, error in (
            (True, [], "wrong-web-app-starter"),
            (False, [self.pages.first], "wrong-web-app-starter"),
            (True, [self.pages.first], "missing-web-app-experiment"),
        ):
            self.pages.visits = visits
            client.script.side_effect = [document, False]
            with self.assertRaisesRegex(apps.Mismatch, "^" + error + "$"):
                apps.start_settings(ctx, client)
        client.script.side_effect = [True, True]
        apps.start_settings(ctx, client)
        self.assertEqual(client.script.call_args_list[-2].args[1], self.pages.first)
        client.navigate.assert_not_called()
        client.command.assert_not_called()

    def test_only_exact_guest_toast_receives_decline(self):
        desktop, mouse = Mock(), Mock()
        desktop.monitors = [{}, dict(left=0, top=0, width=1024, height=768)]
        with patch.object(apps.hashlib, "sha256") as sha:
            sha.return_value.hexdigest.return_value = "other"
            self.assertFalse(apps.decline_ocean_pin(desktop, mouse))
            sha.return_value.hexdigest.side_effect = [apps.OCEAN_PIN, "changed"]
            self.assertFalse(apps.decline_ocean_pin(desktop, mouse))
            mouse.SetCursorPos.assert_not_called()
            sha.return_value.hexdigest.side_effect = [apps.OCEAN_PIN] * 2
            self.assertTrue(apps.decline_ocean_pin(desktop, mouse))
            self.assertEqual(mouse.SetCursorPos.call_args_list[0].args, (910, 675))
            self.assertEqual([c.args[0] for c in mouse.mouse_event.call_args_list], [2, 4])
        desktop.monitors[1]["width"] = 1920
        self.assertFalse(apps.decline_ocean_pin(desktop, mouse))
        for key in ("QA_OFFLINE", "GITHUB_ACTIONS", "RUNNER_ENVIRONMENT"):
            with patch.dict(apps.os.environ, {key: ""}):
                self.assertFalse(apps.guest_pin_prompt())

    def test_unknown_or_changing_prompt_never_clicks_or_exports_pixels(self):
        desktop, mouse = Mock(), Mock()
        desktop.monitors = [{}, dict(left=0, top=0, width=1024, height=768)]
        with patch.object(apps.hashlib, "sha256") as sha:
            for digests, expected in ((["private"], "unmatched"),
                                      ([apps.OCEAN_PIN, "private"], "changed")):
                sha.return_value.hexdigest.side_effect = digests
                observed = set()
                self.assertFalse(apps.decline_ocean_pin(desktop, mouse, observed))
                self.assertEqual(observed, {expected})
        mouse.SetCursorPos.assert_not_called()
        mouse.mouse_event.assert_not_called()

    @patch("auto_apps.time.sleep")
    def test_guest_pin_releases_button_if_press_delivery_is_uncertain(self, sleep):
        desktop, mouse = Mock(), Mock()
        desktop.monitors = [{}, dict(left=0, top=0, width=1024, height=768)]
        with patch.object(apps.hashlib, "sha256") as sha:
            sha.return_value.hexdigest.return_value = apps.OCEAN_PIN
            mouse.mouse_event.side_effect = [OSError(), None]
            with self.assertRaises(OSError):
                apps.decline_ocean_pin(desktop, mouse)
            self.assertEqual([c.args[0] for c in mouse.mouse_event.call_args_list], [2, 4])

    @patch("auto_apps.platform.system", return_value="Windows")
    @patch("auto_apps.time.sleep")
    def test_stalled_rename_reports_pin_delivery_and_never_clicks_twice(self, sleep, system):
        for sent, label in ((True, "sent"), (False, "unconfirmed")):
            client = Mock()
            client.script.side_effect = [None, True, None] + ([] if sent else [True]) + ["open", "shortcut-present"]
            with patch.object(apps, "guest_pin_prompt", return_value=sent) as prompt, \
                    patch.object(apps.time, "monotonic", side_effect=[0, 1, 19, 20]), \
                    self.assertRaisesRegex(apps.Mismatch,
                        f"^web-app-list-after-rename-dialog-open-pin-{label}-win-shortcut-present$"):
                apps.observe_rename(client)
            self.assertEqual(prompt.call_count, 1 if sent else 2)
            client.command.assert_not_called()

    def test_block_before_fixture_creation_without_isolated_guest(self):
        for key in ("pwa.confirm-removal", "pwa.reset-deleted-container"):
            for guest in (False, None, 1, "yes"):
                ctx = SimpleNamespace(key=key, profile=self.profile, isolated_guest=guest, prefs={}, launch=Mock())
                with self.assertRaises(apps.ControlUnavailable):
                    apps.run(ctx)
                self.assertFalse(self.store.parent.exists())
                self.assertEqual(ctx.prefs, {})
                ctx.launch.assert_not_called()

    def test_guest_reset_uses_raster_icons_and_preserves_every_other_field(self):
        import base64
        import struct
        import zlib

        ctx = SimpleNamespace(key="pwa.reset-deleted-container", isolated_guest=True,
                              profile=self.profile, prefs={}, pages=self.pages)
        with patch.object(apps, "reset") as reset:
            apps.run(ctx)
        reset.assert_called_once()
        self.assertIs(ctx.prefs["browser.shell.shortcut.test"], True)
        self.assertNotIn("browser.shell.shortcut.test", apps.pwa.PREFS)
        records = json.loads(self.store.read_bytes())
        manual = json.loads(pwa.reset_fixture())
        self.assertEqual(records.keys(), manual.keys())
        colors = set()
        for key, app in records.items():
            prefix, data = app.pop("icon").split(",", 1)
            self.assertEqual(prefix, "data:image/png;base64")
            png = base64.b64decode(data, validate=True)
            contract.png(png)
            self.assertEqual(struct.unpack(">2I5B", png[16:29]), (128, 128, 8, 2, 0, 0, 0))
            size = int.from_bytes(png[33:37], "big")
            pixels = zlib.decompress(png[41:41+size])
            color = pixels[1:4]
            self.assertEqual(pixels, (b"\0" + color*128)*128)
            colors.add(color)
            manual[key].pop("icon")
            self.assertEqual(app, manual[key])
        self.assertEqual(len(colors), 2)

    def test_alert_diagnostics_are_bounded_and_still_fail_before_bridge_read(self):
        for value in ("rename", "container", "native", "uninstall", "private message"):
            client = Mock()
            client.script.return_value = value
            with self.assertRaises(apps.Mismatch) as exc:
                apps.listed(client, apps.OCEAN, apps.RED_URL, 7, "QA Temporary")
            expected = value if value != "private message" else "unknown"
            self.assertEqual(str(exc.exception), "web-app-alert-" + expected)
            client.command.assert_not_called()

    def test_reset_list_timeouts_distinguish_before_and_after_rename(self):
        with patch.object(apps.time, "monotonic", side_effect=[0, 21]):
            client = Mock()
            with self.assertRaisesRegex(apps.Mismatch, "^web-app-list-before-rename$"):
                apps.before_rename(client)
            client.script.assert_not_called()
            client.context.assert_not_called()
            client.command.assert_not_called()
        for dialog, state, expected in (
            ("open", "shortcut-present", "open-win-shortcut-present"),
            ("closed", "no-shortcut", "closed-win-no-shortcut"),
            ("other", None, "other"),
            ("private text", {"unknown": True}, "unknown"),
            (RuntimeError("private text"), RuntimeError("private path"), "unknown"),
        ):
            with self.subTest(expected=expected), patch.object(apps.time, "monotonic", side_effect=[0, 21]):
                client = Mock()
                client.script.side_effect = [dialog, state]
                with self.assertRaises(apps.Mismatch) as exc:
                    apps.observe_rename(client)
                self.assertEqual(str(exc.exception), "web-app-list-after-rename-dialog-" + expected)
                client.context.assert_called_once_with("chrome")
                client.command.assert_not_called()

    def test_windows_rename_diagnostics_preserve_failure_and_only_report_known_states(self):
        alert = "web-app-alert-rename"
        with patch.object(apps, "listed", side_effect=apps.Mismatch(alert)):
            for state in ("no-directory", "no-icon", "no-shortcut", "shortcut-present",
                          "access-denied", "not-found", "invalid-argument", "create-shortcut", "write-icon",
                          "native-error", "save-data", "type-error", "pref-disabled", "shortcut-wrapper", "update-root-unavailable",
                          None, "private path", {"unknown": True}, RuntimeError("private text")):
                client = Mock()
                if isinstance(state, Exception):
                    client.script.side_effect = state
                else:
                    client.script.return_value = state
                with self.subTest(state=state), self.assertRaises(apps.Mismatch) as exc:
                    apps.observe_rename(client)
                expected = alert if not isinstance(state, str) or state == "private path" else alert + "-win-" + state
                self.assertEqual(str(exc.exception), expected)
                client.context.assert_called_once_with("chrome")
        client = Mock()
        with patch.object(apps, "listed", side_effect=apps.Mismatch("missing-web-app")):
            with self.assertRaisesRegex(apps.Mismatch, "^missing-web-app$"):
                apps.observe_rename(client)
        client.context.assert_not_called()

    def test_store_requires_exact_url_id_name_and_key(self):
        url = pwa.URL
        red = json.loads(pwa.STORE)[url + ":1"]
        for patch_ in ({"name": apps.BLUE}, {"userContextId": True}, {"id": "qa-sample-0"},
                       {"start_url": url + "-red"}, {"userContextId": 0}):
            with self.assertRaises(apps.Mismatch):
                apps.identities(json.dumps({url + ":1": red | patch_}), None, url, 1)
        with self.assertRaises(apps.Mismatch):
            apps.identities(pwa.STORE, None, url, 1)
        with self.assertRaises(apps.Mismatch):
            apps.identities('{"dup":1,"dup":1}', None, url, 1)

    def test_reject_missing_bridge_and_stale_or_error_ui(self):
        client = Mock()
        client.script.return_value = [dict(name=apps.RED, visible=True, container=True,
            badge="Personal", reset=False, url=pwa.URL)]
        client.command.return_value = {"value": None}
        with self.assertRaisesRegex(apps.Mismatch, "missing-app-bridge"):
            apps.listed(client, None, pwa.URL, 1, "existing")
        client.script.return_value = "error"
        with self.assertRaisesRegex(apps.Mismatch, "web-app-alert"):
            apps.listed(client, None, pwa.URL, 1, "existing")
        for value in (None, [], [dict(open=True, names=[apps.BLUE, apps.RED]),
                                 dict(open=False, names=[apps.BLUE, apps.RED])]):
            client.command.return_value = {"value": value}
            with self.assertRaisesRegex(apps.Mismatch, "unverified-uninstall"):
                apps.uninstall(client)

    def test_only_capture_apps_after_rows_are_onscreen(self):
        client, ctx = Mock(), Mock()
        for value in (False, 1, None, "true"):
            client.command.return_value = {"value": value}
            with self.assertRaisesRegex(apps.Mismatch, "web-app-rows-outside-viewport"):
                apps.capture_apps(ctx, client, "restarted", [apps.RED])
        ctx.capture.assert_not_called()
        client.command.return_value = {"value": True}
        apps.capture_apps(ctx, client, "restarted", [apps.RED])
        ctx.capture.assert_called_once_with("restarted")

    def test_scroll_then_check_names_occlusion_and_viewport(self):
        js = """
        const check = new Function(""" + json.dumps(apps._SHOW_APPS) + """);
        const assert = require("node:assert/strict");
        globalThis.innerWidth=880; globalThis.innerHeight=600;
        for(const mode of ["ok","clipped","covered","wrong","hidden-reset"]) {
            let moved=false, frames=0, hits={};
            globalThis.requestAnimationFrame=f=>{frames++;f()};
            const control=(text,y)=>{
                const node={innerText:text,isConnected:true,contains:n=>node===n,
                    getBoundingClientRect:()=>({left:0,right:80,width:80,height:20,
                        top:moved?y:y+900,bottom:moved?y+20:y+920})};
                hits[y+10]=node;
                return node;
            };
            const name=control(mode==="wrong"?"Blue":"Red",200);
            const reset=control("Reset",mode==="hidden-reset"?640:360);
            const btn=control("Uninstall App",mode==="clipped"?590:420);
            btn.parentElement={parentElement:{querySelector:()=>name,
                querySelectorAll:()=>[reset,btn],scrollIntoView:()=>{moved=true}}};
            globalThis.document={querySelectorAll:()=>[btn],
                elementFromPoint:(x,y)=>mode==="covered"?null:hits[y]};
            let result;
            check(["Red"], value=>{result=value});
            assert.equal(frames,2);
            assert.equal(result,mode==="ok");
        }
        """
        subprocess.run(["node", "-e", js], check=True, timeout=10)

    def simulate(self, key):
        self.labels = []
        client = Mock()
        def command(cmd, params=None):
            if params and params.get("script") == apps._SHOW_APPS:
                return {"value": True}
            return {"value": {"element-6066-11e4-a52e-4f735466cecf": "field"}}

        client.command.side_effect = command
        client.script.side_effect = lambda script, *args: (
            9 if "svc.create" in script else "9" if " select" in script else apps.BLUE)
        self.launched = 0

        @contextmanager
        def launch():
            self.launched += 1
            yield client

        ctx = SimpleNamespace(key=key, prefs={}, profile=self.profile, isolated_guest=True,
                              launch=launch, capture=self.labels.append, pages=self.pages)
        for func in ("start_settings", "dialog", "open_apps", "remove_disposable", "viewport", "uninstall"):
            self.enterContext(patch.object(apps, func))
        self.enterContext(patch.object(apps, "controls", return_value=(Mock(), Mock(), Mock(), Mock())))
        self.enterContext(patch.object(apps, "contact", side_effect=lambda ctx, _: ctx.capture("contact")))

        def observe(client, blue, red_url, red_container, badge=None):
            data = json.loads(pwa.STORE if red_url == pwa.URL else pwa.reset_fixture())
            blue_data = data.pop(pwa.URL + ":0")
            red = data.pop(red_url + ":1")
            if blue:
                data[pwa.URL + ":0"] = blue_data | {"name": blue}
            data[f"{red_url}:{red_container}"] = red | {"userContextId": red_container}
            self.store.write_text(json.dumps(data), encoding="utf8")
            records = apps.stored(self.store, blue, red_url, red_container)
            return list(records.values()), badge == "Container deleted"

        def menu(ctx, client, records, capture=False):
            if capture:
                ctx.capture("menu")
            return list(records)

        self.enterContext(patch.object(apps, "listed", side_effect=observe))
        self.enterContext(patch.object(apps, "menu", side_effect=menu))
        result = apps.run(ctx)
        self.assertEqual(self.launched, 2)
        self.assertCountEqual(self.labels, ["contact", *contract.CHECKPOINT_VIEWS[key].split()])
        validate(key, result["stages"])
        return result["stages"]

    def test_confirm_transition_labels_and_two_store_reads(self):
        stages = self.simulate("pwa.confirm-removal")
        self.assertEqual(self.labels[:4], ["initial", "dialog", "immediate", "reloaded"])
        self.assertEqual(stages["after_restart"], [pwa.URL + ":1", "qa-sample-1", 1])

    def test_reset_retains_both_identities_and_measures_new_context(self):
        stages = self.simulate("pwa.reset-deleted-container")
        self.assertEqual(stages["created_container"], 9)
        self.assertEqual(stages["saved_container"], 9)
        for invalid in (dict(saved_container=1), dict(restarted_warning=True),
                        dict(deleted_warning=False), dict(reset_warning=True)):
            with self.assertRaises(ValueError):
                validate("pwa.reset-deleted-container", stages | invalid)
