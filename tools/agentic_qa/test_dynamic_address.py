# SPDX-License-Identifier: MPL-2.0
from contextlib import ExitStack, nullcontext
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import auto_address as address
from design_schema import validate_steps
import dynamic_address as app
import dynamic_browser as browser
from dynamic_schema import ADDRESS_OPS, SCHEMA
from settings_ui import ControlUnavailable, Mismatch


def step(op):
    return dict(op=op, expect={key: values[0] for key, values in SCHEMA[op].items()})


class GeneratedAddressTest(unittest.TestCase):
    def setUp(self):
        self.ctx = SimpleNamespace(key="generated.copy", isolated_guest=True, prefs={}, capture=Mock())
        self.url = "http://127.0.0.1/sample/address"

    def test_only_terminal_after_normal_steps(self):
        for op in ADDRESS_OPS:
            validate_steps([step("navigate_first"), step("restart"), step(op)])
            for ops in ((op, "restart"), (op, op), ("window_private", op), ("tab_new", op)):
                steps = list(map(step, ops))
                with self.assertRaisesRegex(ValueError, "address-sequence"):
                    validate_steps(steps)
                with self.assertRaisesRegex(ValueError, "address-sequence"):
                    browser.run(self.ctx, steps)

    def test_never_touch_an_unisolated_browser(self):
        for isolated, key in ((False, "generated.copy"), (True, "pwa.readonly-address")):
            self.ctx.isolated_guest, self.ctx.key = isolated, key
            with patch.object(address, "seed") as seed, patch.object(address, "launch_app") as launch:
                with self.assertRaises(ControlUnavailable):
                    browser.run(self.ctx, [step("navigate_first"), step("pwa_copy_address")])
                with self.assertRaises(ControlUnavailable):
                    app.measure(self.ctx, Mock(), self.url, "pwa_copy_address", "first")
                seed.assert_not_called()
                launch.assert_not_called()

    def test_follow_up_has_the_same_guest_requirement(self):
        self.ctx.key = "explore.follow-up"
        app.guard(self.ctx)
        self.ctx.isolated_guest = False
        with self.assertRaises(ControlUnavailable):
            app.guard(self.ctx)

    def test_guest_lifetime_includes_restart_and_capture(self):
        client = Mock()
        client.script.return_value = True
        self.ctx.launch = Mock(side_effect=[nullcontext(client), nullcontext(client)])
        source = dict(id="a", windows=1, private=False, tabs=1, selected=1, page="blank",
                      named=True, tablist=True)
        steps = [step("restart"), step("pwa_copy_address")]
        source.update(steps[0]["expect"])
        wm = Mock()
        wm.__enter__ = Mock()
        wm.__exit__ = Mock(return_value=False)

        def measured(*args):
            wm.__exit__.assert_not_called()
            return dict(readonly=True, expanded=True, pastedFull=True)

        with patch.object(address, "seed", return_value=self.url), \
                patch.object(address, "window_manager", return_value=wm), \
                patch.object(address, "preserve_windows_cursor", return_value=nullcontext()), \
                patch.object(browser, "state", return_value=source), patch.object(app, "measure", measured):
            result = browser.run(self.ctx, steps)
        self.assertEqual(result["trace"][-1]["actual"], steps[-1]["expect"])
        self.assertEqual(self.ctx.prefs["browser.startup.page"], 3)
        self.assertEqual([c.args[0] for c in self.ctx.capture.call_args_list], ["s0", "s1"])
        wm.__exit__.assert_called_once()

    def test_generated_address_binds_exact_source_or_stops_before_launch(self):
        blank = dict(id="a", windows=1, private=False, tabs=1, selected=1, page="blank",
                     named=True, tablist=True)
        last = dict(blank, page="last")
        for change in ({}, {"id": "b"}, {"page": "first"}, {"page": "other"}, {"tabs": 2},
                       {"private": True}, {"windows": 2}):
            client = Mock()
            client.script.return_value = True
            self.ctx.launch = Mock(return_value=nullcontext(client))
            with self.subTest(change=change), patch.object(app, "prepare", return_value=self.url), \
                    patch.object(browser, "navigate"), patch.object(browser, "state",
                    side_effect=[blank, last, dict(last, **change)]), patch.object(app, "measure",
                    return_value={}) as measure:
                steps = [step("navigate_last"), step("pwa_copy_selection")]
                if change:
                    with self.assertRaisesRegex(Mismatch, "unexpected-address-source"):
                        browser.run(self.ctx, steps)
                    measure.assert_not_called()
                else:
                    browser.run(self.ctx, steps)
                    measure.assert_called_once_with(self.ctx, client, self.url, "pwa_copy_selection", "last")

    def test_windows_address_checks_observed_document_and_visits(self):
        import auto_apps
        pages = SimpleNamespace(first="url1", last="url2", visits=["url2"])
        self.ctx.pages = pages
        with patch("browser._bind_settings_tab"), patch("auto_apps.platform.system", return_value="Windows"):
            client = Mock()
            client.script.return_value = True
            auto_apps.start_settings(self.ctx, client, source_page="last")
            self.assertEqual(client.script.call_args_list[0].args[1:], ("url2", "Last"))
            with self.assertRaisesRegex(Mismatch, "wrong-web-app-starter"):
                auto_apps.start_settings(self.ctx, client)
            with self.assertRaisesRegex(Mismatch, "wrong-web-app-starter"):
                auto_apps.start_settings(self.ctx, client, source_page="other")
            auto_apps.start_settings(self.ctx, client, source_page="blank")
            client.script.return_value = False
            with self.assertRaisesRegex(Mismatch, "wrong-web-app-starter"):
                auto_apps.start_settings(self.ctx, client, source_page="blank")
            client.navigate.assert_not_called()

    def test_menu_close_timeout_stops_before_paste(self):
        client = Mock()
        client.script.side_effect = [True, [0, 0], True, False]
        with ExitStack() as stack:
            for name in ("launch_app", "pointer", "bind_address_content", "key"):
                stack.enter_context(patch.object(address, name))
            # Copy activates immediately, but the first close probe fails
            # and the next clock reading is past the deadline.
            stack.enter_context(patch("auto_apps.time.monotonic", side_effect=[0, 0, 0, 0, 21]))
            stack.enter_context(patch("auto_apps.time.sleep"))
            with self.assertRaisesRegex(Mismatch, "^address-menu-still-open$"):
                app.measure(self.ctx, client, self.url, "pwa_copy_address", "first")
            address.bind_address_content.assert_not_called()
            address.key.assert_not_called()

    def test_native_menu_and_paste_are_independent_requirements(self):
        for op in ADDRESS_OPS:
            partial = op == "pwa_copy_selection"
            bounds = [2, 9] if partial else [0, 0]
            expected = bounds if partial else [0, len(self.url)]
            for failure in (None, "selection", "menu", "paste"):
                with self.subTest(op=op, failure=failure), ExitStack() as stack:
                    client = Mock()
                    client.script.side_effect = [
                        True, ([3, 10] if failure == "selection" else bounds),
                        failure != "menu", True, True, failure != "paste",
                    ]
                    for name in ("launch_app", "selection", "bind_address_content", "key", "pointer"):
                        stack.enter_context(patch.object(address, name))
                    address.selection.return_value = [2, 9]
                    stack.enter_context(patch.object(app, "until", lambda label, probe: probe()))
                    if failure:
                        with self.assertRaises(Mismatch):
                            app.measure(self.ctx, client, self.url, op, "first")
                        if failure == "selection":
                            address.pointer.assert_not_called()
                        if failure != "paste":
                            address.key.assert_not_called()
                        continue
                    actual = app.measure(self.ctx, client, self.url, op, "first")
                    self.assertEqual(dict(actual, named=True, tablist=True), step(op)["expect"])
                    address.pointer.assert_called_once_with(client, self.url, "partial-menu" if partial else "menu")
                    self.assertEqual(client.script.call_args_list[2].args[2:], tuple(expected))
                    self.assertEqual(client.script.call_args.args[1:], tuple(expected))
                    address.key.assert_called_once()
