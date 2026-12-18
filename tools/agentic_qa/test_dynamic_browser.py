# SPDX-License-Identifier: MPL-2.0
"""Offline guardrails for generated browser actions. No browser or network required."""
from contextlib import contextmanager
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
        for probe in (style, active, step("inspect_sidebar"), step("inspect_accessibility")):
            op, expected = probe["op"], probe["expect"]
            client.script.return_value = expected
            self.assertEqual(browser.state(ctx, client, op), expected)
            for field in expected:
                for value in (None, 1, "unknown"):
                    client.script.return_value = expected | {field: value}
                    with self.assertRaisesRegex(Mismatch, "unsupported-" + op):
                        browser.state(ctx, client, op)
            client.script.return_value = {"unsupported": True}
            with self.assertRaisesRegex(Mismatch, "unsupported-" + op):
                browser.state(ctx, client, op)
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
