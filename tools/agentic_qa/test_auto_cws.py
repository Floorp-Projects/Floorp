# SPDX-License-Identifier: MPL-2.0

import unittest
from contextlib import contextmanager
from types import SimpleNamespace

import auto_cws
import browser
from contract import CHECKPOINTS, CHECKPOINT_VIEWS
from settings_ui import ControlUnavailable, Mismatch


KEY = "chrome-web-store.header-control"
INITIAL = [1, 1, 0, 0, "initial"]
REDRAW = [1, 1, 0, 0, "redraw"]


def row(**edits):
    data = {
        "total": 1,
        "direct": 1,
        "outside": 0,
        "wrong": 0,
        "version": "initial",
    }
    data.update(edits)
    return data


class ChromeWebStoreScenarioTest(unittest.TestCase):
    def test_scenario_registration_and_checkpoint_inventory(self):
        self.assertIs(browser.scenario_module(KEY), auto_cws)
        self.assertEqual(CHECKPOINT_VIEWS[KEY], "initial redraw")
        self.assertEqual(CHECKPOINTS[KEY], {"initial": INITIAL, "redraw": REDRAW})

    def test_scenario_needs_no_network_proxy_or_trust_configuration(self):
        self.assertFalse(hasattr(auto_cws, "StoreProxy"))
        self.assertFalse(hasattr(auto_cws, "configure"))
        for script in (auto_cws.SETUP, auto_cws.REDRAW, auto_cws.MEASURE, auto_cws.MARK):
            with self.subTest(script=script[:32]):
                self.assertNotIn("network.proxy", script)
                self.assertNotIn("cert", script.lower())
                self.assertNotIn("chromewebstore.google.com", script)
                self.assertNotIn("https://", script)

    def test_fixture_uses_product_domutils_on_a_visible_local_synthetic_dom(self):
        self.assertIn("resource://noraneko/modules/chrome-web-store/DOMUtils.sys.mjs", auto_cws.COMMON)
        self.assertIn("placeFloorpControlInExtensionHeader(root, EXTENSION_ID, qaVisible", auto_cws.COMMON)
        self.assertNotIn("qaPlace(document)", auto_cws.COMMON + auto_cws.SETUP + auto_cws.REDRAW)
        self.assertIn("qaPlace(fixture)", auto_cws.SETUP)
        self.assertIn("qaPlace(root)", auto_cws.REDRAW)
        self.assertIn('createElementNS(XHTML, "main")', auto_cws.SETUP)
        self.assertIn('createElementNS(XHTML, "section")', auto_cws.COMMON)
        self.assertIn('createElementNS(XHTML, "h1")', auto_cws.COMMON)
        self.assertIn("position:fixed", auto_cws.SETUP)
        self.assertIn("header.replaceWith(replacement)", auto_cws.REDRAW)
        self.assertNotIn("main.replaceWith", auto_cws.REDRAW)
        self.assertIn("getComputedStyle(element)", auto_cws.COMMON)
        self.assertIn('visibility !== "hidden"', auto_cws.COMMON)
        self.assertIn('opacity !== "0"', auto_cws.COMMON)
        self.assertIn('root.querySelectorAll("#floorp-add-extension-btn")', auto_cws.MEASURE)
        self.assertNotIn('document.querySelectorAll("#floorp-add-extension-btn")', auto_cws.MEASURE)

    def test_measured_stage_uses_browser_values_without_unconditional_success(self):
        self.assertEqual(auto_cws.measured_stage(row()), INITIAL)
        self.assertEqual(auto_cws.measured_stage(row(version="redraw")), REDRAW)
        self.assertIsNone(auto_cws.measured_stage(None))
        for edit in ({"total": 2}, {"direct": 0}, {"outside": 1}, {"wrong": 1}, {"version": "missing"}):
            with self.subTest(edit=edit):
                self.assertNotEqual(auto_cws.measured_stage(row(**edit)), INITIAL)
        for edit in (
            {"total": True}, {"direct": "1"}, {"outside": None}, {"wrong": 0.0}, {"version": 1},
        ):
            with self.subTest(edit=edit), self.assertRaisesRegex(Mismatch, "invalid-cws-measurement"):
                auto_cws.measured_stage(row(**edit))

    def test_capture_marker_waits_for_paint_before_the_screenshot(self):
        self.assertIn("requestAnimationFrame", auto_cws.MARK)
        calls = []
        client = SimpleNamespace(command=lambda *args: calls.append(args) or {"value": True})
        auto_cws._mark(client, "initial")
        self.assertEqual(calls[0][0], "WebDriver:ExecuteAsyncScript")
        self.assertEqual(calls[0][1]["args"], ["initial"])

    def test_fixture_rows_reject_unrendered_or_malformed_fixtures(self):
        with self.assertRaisesRegex(ControlUnavailable, "cws-fixture"):
            auto_cws.fixture_row({"fixture": False, "header": True}, ("fixture", "header"), "cws-fixture")
        with self.assertRaisesRegex(Mismatch, "invalid-cws-fixture"):
            auto_cws.fixture_row({"fixture": True}, ("fixture", "header"), "cws-fixture")

    def test_run_records_initial_and_redraw_without_navigation(self):
        state = {"version": "initial", "control": True}
        captures = []
        commands = []
        scripts = []

        class FakeClient:
            def script(self, script, *args):
                scripts.append(script)
                if script == auto_cws.SETUP:
                    return {"fixture": True, "header": True}
                if script == auto_cws.REDRAW:
                    state["version"] = "redraw"
                    return {"fixture": True, "header": True, "removed": True}
                if script == auto_cws.MEASURE:
                    if not state["control"]:
                        return row(total=0, direct=0)
                    return row(version=state["version"])
                return True

            def command(self, name, parameters=None):
                commands.append(name)
                if name == "WebDriver:ExecuteAsyncScript":
                    return {"value": True}
                return {}

        client = FakeClient()

        @contextmanager
        def launch():
            yield client

        class FakeCtx:
            key = KEY
            prefs = {}

            def launch(self):
                return launch()

            def capture(self, label):
                captures.append(label)

        ctx = FakeCtx()
        result = auto_cws.run(ctx)
        self.assertEqual(ctx.prefs, {})
        self.assertEqual(scripts, [auto_cws.SETUP, auto_cws.MEASURE, auto_cws.REDRAW, auto_cws.MEASURE, auto_cws.CLEANUP])
        self.assertEqual(captures, ["contact", "initial", "redraw"])
        self.assertEqual(result["stages"], {"initial": INITIAL, "redraw": REDRAW})
        self.assertNotIn("WebDriver:Navigate", commands)
        self.assertNotIn("WebDriver:Refresh", commands)
        self.assertNotIn("WebDriver:Back", commands)

    def test_unknown_scenario_is_rejected_before_launch(self):
        ctx = SimpleNamespace(key="other", prefs={}, launch=None)
        with self.assertRaisesRegex(Mismatch, "unknown-cws-case"):
            auto_cws.run(ctx)


if __name__ == "__main__":
    unittest.main()
