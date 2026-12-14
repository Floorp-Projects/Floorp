# SPDX-License-Identifier: MPL-2.0
"""Contract checks only. No mocked receipt qualifies a product."""
import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import browser


Marionette = browser.native.Marionette
PACKAGE = {"version": "162.0", "floorp_version": "12.21.5",
           "build_id": "20261208175451", "target": "linux-x64"}
CASE = {"key": "fixture.owned", "steps": ["startup", "tabs"], "fixture": "fresh",
        "expect": {"ready": True, "tab_roundtrip": True}}


class BrowserTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.enterContext(patch.dict(browser.os.environ, {"MOZ_HEADLESS": "1"}))
        self.client = Mock()
        self.client.script.return_value = {
            "abi": "x86_64", "build_id": PACKAGE["build_id"], "platform_id": PACKAGE["build_id"],
            "version": PACKAGE["version"], "floorp_version": "12.21.5",
            "build_id2": "01a258ff-9030-7564-996b-99f0c5f63728",
        }
        self.client.command.side_effect = [
            {"value": {"ready": True}}, {"value": {"tab_roundtrip": True}},
            {"value": base64.b64encode(b"\x89PNG\r\n\x1a\n").decode()},
        ]
        self.host = Mock(returncode=0)
        self.host.poll.return_value = None
        self.launch = self.enterContext(patch.object(browser.native, "HostProcess", return_value=self.host))
        self.enterContext(patch.object(browser.native, "Marionette", return_value=self.client))
        self.enterContext(patch.object(browser, "_target", return_value="linux-x64"))

    def run_case(self):
        return browser._case(0, CASE, PACKAGE, self.root / "floorp", None, self.root, "a" * 64)

    def test_clean_launch_does_not_export_tokens(self):
        with patch.dict(browser.os.environ, {"GH_TOKEN": "not-for-children", "GITHUB_ENV": "/runner",
                                           "WINDSURF_API_KEY": "private", "MOZ_DISABLE_CONTENT_SANDBOX": "1"}):
            row = self.run_case()
        self.assertEqual(row["status"], "pass")
        self.assertEqual(row["observed"], CASE["expect"])
        self.host.verify_session.assert_called_once_with(self.client.session)
        self.host.close.assert_called_once()
        self.assertFalse(self.launch.call_args.args[2].exists())
        env = self.launch.call_args.kwargs["env"]
        self.assertTrue({"GH_TOKEN", "GITHUB_ENV", "WINDSURF_API_KEY", "MOZ_DISABLE_CONTENT_SANDBOX"}.isdisjoint(env))
        log = json.loads((self.root / "0.json").read_text())
        self.assertEqual(log["steps"], CASE["steps"])
        self.assertEqual(log["binding"], "a" * 64)
        self.assertEqual(log["screens"], {"0-2.png": hashlib.sha256((self.root / "0-2.png").read_bytes()).hexdigest()})

    def test_wrong_build_does_not_operate(self):
        self.client.script.return_value["platform_id"] = "20261208175452"
        self.assertEqual(self.run_case()["status"], "blocked")
        self.client.command.assert_not_called()
        self.host.close.assert_called_once()

    def test_wrong_floorp_version_blocks_even_on_matching_runtime(self):
        self.client.script.return_value["floorp_version"] = "12.21.4"
        self.assertEqual(self.run_case()["status"], "blocked")
        self.client.command.assert_not_called()
        self.host.close.assert_called_once()

    def test_browser_regression_stops_original_case(self):
        self.client.command.side_effect = [{"value": {"ready": False}}]
        self.assertEqual(self.run_case()["status"], "fail")
        self.assertEqual(self.launch.call_count, 1)
        self.host.close.assert_called_once()

    def test_transport_error_is_redacted(self):
        self.client.command.side_effect = RuntimeError("untrusted response")
        self.assertEqual(self.run_case()["status"], "blocked")
        self.assertNotIn("untrusted response", (self.root / "0.json").read_text())

    def test_nonzero_exit_is_not_success(self):
        self.host.returncode = 1
        self.assertEqual(self.run_case()["status"], "fail")

    def test_wrong_platform_and_candidate_mismatch_stop_before_install(self):
        archive = self.root / "package.tar.xz"
        archive.write_bytes(b"other package")
        with self.assertRaises(ValueError):
            browser.execute(archive, None, dict(PACKAGE, sha256="a" * 64), [CASE], self.root, {})
        with self.assertRaises(ValueError):
            browser.execute(archive, None, dict(PACKAGE, target="macos-arm64"), [CASE], self.root, {})
        self.launch.assert_not_called()

    def test_only_prelaunch_display_failure_is_manual_eligible(self):
        with patch.dict(browser.os.environ, {}, clear=True), patch.object(browser.platform, "system", return_value="Linux"):
            row = self.run_case()
        self.assertEqual((row["status"], row["reason"], row["observed"]), ("blocked", "environment", {}))
        self.assertEqual(json.loads((self.root / "0.json").read_text())["events"], [{"blocked": "no-display"}])
        self.launch.assert_not_called()

    def test_bounded_rpc(self):
        client = Marionette.__new__(Marionette)
        client.buffer = b"9000000:"
        client.max_frame = 8 * 1024 * 1024
        with self.assertRaises(ValueError):
            client.receive()


class SavedSessionTest(unittest.TestCase):
    marker = "about:robots#synthetic"

    def setUp(self):
        self.window = {"selected": 3, "tabs": [
            self.tab("about:blank"), self.tab(self.marker + "-left"), self.tab(self.marker),
        ]}
        self.state = {"selectedWindow": 1, "windows": [self.window]}

    @staticmethod
    def tab(url):
        return {"entries": [{"url": url}], "index": 1}

    def test_open_current_entries_in_order_with_the_active_tab(self):
        self.state["_closedWindows"] = [dict(tabs=[self.tab(self.marker + "-closed")])]
        self.window["tabs"][1]["entries"].append({"url": "about:blank"})
        self.assertTrue(browser._open_tabs_saved(self.state, self.marker))

    def test_live_reopened_tab_can_precede_its_session_history(self):
        # Run the actual Marionette script against a deliberately stale
        # SessionStore. Touching the pending tab's browser is also a failure.
        program = """
        const marker = "about:robots#synthetic";
        const page = spec => ({currentURI: {spec}, webProgress: {isLoadingDocument: false}});
        const linked = (url, saved) => ({
          linkedPanel: "panel", linkedBrowser: page(url), saved, hasAttribute: () => false
        });
        const pending = {
          saved: marker + "-left", get linkedBrowser() { throw Error("woke pending tab"); }
        };
        const selected = linked(marker, marker);
        const tabs = [pending, selected];
        global.window = {wrappedJSObject: {
          gBrowser: {tabs, selectedTab: selected, selectedBrowser: selected.linkedBrowser},
          SessionStore: {getTabState: tab => JSON.stringify({entries: [{url: tab.saved}]})}
        }};
        global.Services = {prefs: {
          getIntPref: () => 3, getStringPref: () => "about:blank#synthetic"
        }};
        const act = new Function(require("node:fs").readFileSync(0, "utf8"));
        const observe = () => new Promise(done => act("restore", marker, done));
        (async () => {
          const clean = await observe();
          tabs.push(linked(marker + "-closed", "about:blank"));
          console.log(JSON.stringify([clean, await observe()]));
        })();
        """
        result = subprocess.run(["node", "-e", program], input=browser.ACTIONS, capture_output=True,
                                text=True, check=True, timeout=10)
        clean, reopened = json.loads(result.stdout)
        self.assertTrue(clean["closed_tab_absent"])
        self.assertEqual(reopened, dict(clean, closed_tab_absent=False))

    def test_closed_window_or_history_entry_does_not_prove_restoration(self):
        self.window["tabs"][-1]["entries"].append({"url": "about:blank"})
        self.window["tabs"][-1]["index"] = 2
        self.assertFalse(browser._open_tabs_saved(self.state, self.marker))
        self.state["_closedWindows"] = [dict(tabs=[self.tab(self.marker)])]
        self.window["tabs"].pop()
        self.assertFalse(browser._open_tabs_saved(self.state, self.marker))

    def test_missing_reordered_duplicate_hidden_or_reopened_tabs_and_lost_selection(self):
        for mutate in (
            lambda w: w["tabs"].pop(1),
            lambda w: w["tabs"].reverse(),
            lambda w: w["tabs"].append(self.tab(self.marker)),
            lambda w: w["tabs"][1].update(hidden=True),
            lambda w: w["tabs"].append(self.tab(self.marker + "-closed")),
            lambda w: w.update(selected=2),
            lambda w: w["tabs"][-1].update(index=0),
        ):
            state = deepcopy(self.state)
            mutate(state["windows"][0])
            with self.subTest(state=state):
                self.assertFalse(browser._open_tabs_saved(state, self.marker))
        self.state["windows"].append(dict(tabs=[self.tab(self.marker)]))
        self.assertFalse(browser._open_tabs_saved(self.state, self.marker))
