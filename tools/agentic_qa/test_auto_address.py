# SPDX-License-Identifier: MPL-2.0
import json
from contextlib import nullcontext
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.request import urlopen

import auto_address as address
import browser
from cases import PR, STABLE, _check
from contract import check_stages
from local_pages import serve
from settings_ui import ControlUnavailable, Mismatch
from test_cases import TRACKED


KEY = "pwa.readonly-address"
OBS = ("readonly", "styles", "double_click", "selection", "copied", "unchanged", "stationary", "moved")


class Address(unittest.TestCase):
    def test_dispatch_and_candidate_admission(self):
        self.assertIs(browser.scenario_module(KEY), address)
        candidate = dict(TRACKED[KEY])
        self.assertEqual(candidate["automation"], "browser")
        self.assertIs(candidate["required"], True)
        self.assertEqual(candidate["fixture"], "fresh")
        self.assertEqual(set(candidate["modes"]), {"pr", "stable"})
        self.assertEqual(set(candidate["targets"]), STABLE)
        self.assertEqual(set(candidate["targets"]) & PR, PR)
        self.assertEqual(candidate["spec"], "browser-features/chrome/common/pwa/test/readonly-address.md")
        candidate.pop("source")
        _check(candidate, {candidate["spec"]})
        for invalid in (dict(required=False), dict(automation="manual"), dict(key=KEY+"-typo")):
            with self.assertRaises(ValueError):
                _check(candidate | invalid, {candidate["spec"]})

    def test_no_host_launch_or_profile_creation(self):
        for key, guest in ((KEY, False), ("pwa.unknown", True)):
            with self.assertRaises(ControlUnavailable):
                address.run(SimpleNamespace(key=key, isolated_guest=guest))

    def test_address_launch_cannot_share_the_management_taskbar_identity(self):
        for system in ("Windows", "Linux", "Darwin"):
            with self.subTest(system=system), tempfile.TemporaryDirectory() as tmp, patch.object(
                    address.platform, "system", return_value=system):
                ctx = SimpleNamespace(prefs={}, pages=SimpleNamespace(first="http://127.0.0.1/first"),
                                      profile=Path(tmp))
                url = address.seed(ctx)
                app = json.loads((ctx.profile / "ssb/ssb.json").read_bytes())[url + ":0"]
                management = json.loads(address.reset_store())[address.URL + ":0"]
                self.assertNotEqual(app["id"], management["id"])
                self.assertEqual(app["id"], address.ADDRESS_ID)
                self.assertEqual(app["name"], "QA Blue App")
                self.assertNotIn("pinPromptShown", management)
                if system == "Windows":
                    self.assertIs(app["pinPromptShown"], True)
                    self.assertEqual(ctx.prefs["browser.startup.homepage"], ctx.pages.first)
                    self.assertNotEqual(ctx.pages.first, app["start_url"])
                else:
                    self.assertNotIn("browser.startup.homepage", ctx.prefs)
                    self.assertNotIn("pinPromptShown", app)

    @patch("auto_address.preserve_windows_cursor", return_value=nullcontext())
    def test_fixture_and_two_separate_launches(self, cursor):
        with tempfile.TemporaryDirectory() as tmp, serve() as pages:
            ctx = SimpleNamespace(key=KEY, isolated_guest=True, prefs={}, pages=pages,
                                  profile=Path(tmp), launch=Mock(side_effect=lambda: nullcontext(object())))
            with patch.object(address, "window_manager", return_value=nullcontext()), \
                    patch.object(address, "launch_app") as opened, patch.object(
                    address, "exercise", return_value=dict.fromkeys(OBS, True)) as exercise:
                measured = address.run(ctx)
            self.assertEqual(ctx.launch.call_count, 2)
            self.assertEqual([c.args[-1] for c in opened.call_args_list], [True, False])
            self.assertEqual([c.args[-1] for c in exercise.call_args_list], ["initial", "restarted"])
            url = opened.call_args_list[0].args[2]
            self.assertEqual(opened.call_args_list[1].args[2], url)
            self.assertTrue(url.startswith("http://127.0.0.1:"))
            with urlopen(url, timeout=3) as page:
                self.assertIn(b"<textarea", page.read())
            store = json.loads((ctx.profile / "ssb/ssb.json").read_bytes())
            self.assertEqual(list(store), [url + ":0"])
            self.assertEqual(store[url + ":0"]["start_url"], url)
            check_stages(KEY, tuple(measured["stages"].items()))

    @patch("auto_apps.time.sleep")
    def test_app_readiness_keeps_all_checks_on_one_snapshot(self, sleep):
        client = Mock()
        client.script.side_effect = [[True] * 7 + [False], [False] + [True] * 7, [True] * 8]
        address.wait_for_app(client, "url", True, ["url"], 0)
        self.assertEqual(client.script.call_count, 3)
        self.assertIn("field?.value === arguments[0]", client.script.call_args.args[0])

    def test_menu_launch_separates_starter_from_app_and_rejects_preloading(self):
        for premature in (True, False):
            client = Mock()
            client.handles.side_effect = [["browser"], ["browser", "app"]]
            visits = ["starter", "address"] if premature else ["starter"]
            ctx = SimpleNamespace(pages=SimpleNamespace(visits=visits))
            def click(action, xpath):
                if action == "launch-app":
                    visits.append("address")
            with patch.object(address, "start_settings") as start, patch.object(address, "contact"), \
                    patch.object(address, "open_menu"), patch.object(address, "controls",
                    return_value=(None, Mock(), click, None)), patch.object(address, "wait_for_app") as ready:
                if premature:
                    with self.assertRaisesRegex(Mismatch, "^premature-web-app-request$"):
                        address.launch_app(ctx, client, "address", True)
                    ready.assert_not_called()
                    client.command.assert_not_called()
                else:
                    address.launch_app(ctx, client, "address", True)
                    ready.assert_called_once_with(client, "address", True, visits, 1)
                start.assert_called_once_with(ctx, client, source_page="first")
                self.assertEqual(visits, ["starter", "address"])
                client.navigate.assert_not_called()

    @patch("auto_apps.time.sleep")
    def test_app_timeout_identifies_launch_and_final_conditions_without_browser_data(self, sleep):
        client = Mock()
        for first, stage, count, label in ((True, "initial", 0, "none"), (False, "restarted", 1, "one"),
                                           (False, "restarted", 3, "multiple")):
            client.script.side_effect = [[False] * 8, [True, True, False, False, True, False, True, True]]
            with patch("auto_apps.time.monotonic", side_effect=[0, 1, 19, 20]), self.assertRaisesRegex(
                    Mismatch, "^wrong-app-" + stage + "-document-navigation-focus-requests-" + label + "$"):
                address.wait_for_app(client, "private", first, ["private", "starter"] + ["private"] * count, 1)
        client.script.side_effect = [[True] * 7 + ["private"]]
        with self.assertRaisesRegex(Mismatch, "^invalid-app-snapshot$"):
            address.wait_for_app(client, "private", True, [], 0)
        client.navigate.assert_not_called()
        client.command.assert_not_called()

    @patch("auto_address.platform.system", return_value="Windows")
    @patch("ctypes.windll", create=True)
    def test_restore_guest_cursor_without_click_on_success_and_failure(self, dll, system):
        import ctypes
        from ctypes import wintypes
        mouse = dll.user32
        def read(out):
            point = ctypes.cast(out, ctypes.POINTER(wintypes.POINT)).contents
            point.x, point.y = 333, 222
            return 1
        mouse.GetCursorPos.side_effect = read
        with address.preserve_windows_cursor():
            mouse.SetCursorPos.assert_not_called()
        mouse.SetCursorPos.assert_called_once_with(333, 222)
        mouse.SetCursorPos.reset_mock()
        mouse.SetCursorPos.return_value = 0
        with self.assertRaisesRegex(Mismatch, "^original$"), address.preserve_windows_cursor():
            raise Mismatch("original")
        mouse.SetCursorPos.assert_called_once_with(333, 222)
        with self.assertRaisesRegex(ControlUnavailable, "^guest-cursor-not-restored$"), address.preserve_windows_cursor():
            pass
        mouse.mouse_event.assert_not_called()

    def test_measured_values_drive_the_native_window_regions(self):
        css = (Path(__file__).resolve().parents[2] / "browser-features/chrome/common/pwa"
               / "pwa-window-style.css").read_text(encoding="utf-8")
        for selector, value in (("#nav-bar", "drag"),
                                ('#urlbar-input[readonly][aria-readonly="true"]', "no-drag")):
            with self.subTest(selector=selector):
                self.assertIn(selector + " {\n  --floorp-pwa-window-dragging: " + value
                              + ";\n  -moz-window-dragging: var(--floorp-pwa-window-dragging);", css)

    def test_address_reports_each_mismatch_without_values(self):
        address.check_address([True] * 7)
        for invalid in (None, [], [True] * 6, [True] * 8, "private"):
            with self.assertRaisesRegex(Mismatch, "^address-not-ready$"):
                address.check_address(invalid)
        for i, name in enumerate(("readonly", "aria", "pointer", "selection", "drag", "overlay", "url")):
            for invalid in (False, 1, None, "private"):
                flags = [True] * 7
                flags[i] = invalid
                with self.assertRaisesRegex(Mismatch, "^address-" + name + "$"):
                    address.check_address(flags)
        with self.assertRaisesRegex(Mismatch, "^address-drag-overlay$"):
            address.check_address([True] * 4 + [False, False, True])

    @patch("auto_address.time.sleep")
    def test_native_double_and_held_drag(self, sleep):
        events = []
        def send(*args):
            events.append(args)
        address.perform_gesture(send, 10, 10, "double")
        self.assertEqual(events, [("move", 10, 0), ("down", 10, 1), ("up", 10, 1),
                                  ("down", 10, 2), ("up", 10, 2)])
        events.clear()
        address.perform_gesture(send, 10, 58, "toolbar")
        self.assertEqual(events, [("move", 10, 0), ("down", 10, 1)] +
                         [("drag", x, 1) for x in range(16, 59, 6)] + [("up", 58, 1)])

    @patch("auto_address.time.sleep")
    def test_native_release_after_uncertain_press(self, sleep):
        send = Mock(side_effect=[None, TimeoutError(), None])
        with self.assertRaises(TimeoutError):
            address.perform_gesture(send, 10, 58, "select")
        self.assertEqual(send.call_count, 3)
        self.assertEqual(send.call_args.args, ("up", 10, 1))

    @patch("auto_address.time.sleep")
    def test_native_release_after_motion_error(self, sleep):
        send = Mock(side_effect=[None, None, OSError(), None])
        with self.assertRaises(OSError):
            address.perform_gesture(send, 10, 58, "select")
        self.assertEqual(send.call_args.args, ("up", 16, 1))

    @patch("auto_address.platform.system", return_value="Linux")
    @patch("auto_address.time.sleep")
    @patch("auto_address.subprocess.run")
    def test_guest_context_menu_uses_secondary_button(self, run, sleep, system):
        address.native_gesture(20, 20, 40, "menu")
        self.assertEqual([c.args[0][1:] for c in run.call_args_list],
                         [["mousemove", "20", "40"], ["mousedown", "3"], ["mouseup", "3"]])

    def test_windows_only_drags_confirmed_caption_once(self):
        client = Mock()
        points = [[x, x + 48, 90] for x in (90, 94, 98, 102, 106)]
        client.script.return_value = [123, points]
        # HTTOP, HTCLIENT, HTMAXBUTTON, HTCAPTION, unused
        hit = Mock(side_effect=[12, 1, 9, 2])
        with patch.object(address.platform, "system", return_value="Windows"), \
                patch.object(address, "caption_point", side_effect=lambda pid, pts: address.find_caption(pts, hit)), \
                patch.object(address, "native_gesture") as gesture:
            address.pointer(client, "url", "toolbar")
            gesture.assert_called_once_with(102, 150, 90, "toolbar")
            self.assertEqual(hit.call_count, 4)
            hit.side_effect = [12] * len(points)
            with self.assertRaisesRegex(Mismatch, "^missing-draggable-toolbar$"):
                address.pointer(client, "url", "toolbar")
            gesture.assert_called_once()

    @patch("ctypes.WinDLL", create=True)
    def test_caption_probe_requires_same_guest_and_responsive_window(self, dll):
        import ctypes
        from ctypes import wintypes

        api = dll.return_value
        api.GetForegroundWindow.return_value = 42
        def owner(hwnd, out):
            ctypes.cast(out, ctypes.POINTER(wintypes.DWORD))[0] = 123
            return 1
        api.GetWindowThreadProcessId.side_effect = owner
        points = [[90, 138, 120]]
        with self.assertRaisesRegex(Mismatch, "^wrong-foreground-app$"):
            address.caption_point(321, points)
        api.SendMessageTimeoutW.assert_not_called()
        api.SendMessageTimeoutW.return_value = 0
        with self.assertRaisesRegex(ControlUnavailable, "^toolbar-hit-test$"):
            address.caption_point(123, points)

        def hit(hwnd, message, wparam, lparam, flags, timeout, result):
            self.assertEqual((hwnd, message, lparam), (42, 0x84, (120 << 16) | 90))
            ctypes.cast(result, ctypes.POINTER(ctypes.c_size_t))[0] = 2
            return 1
        api.SendMessageTimeoutW.side_effect = hit
        self.assertEqual(address.caption_point(123, points), points[0])
        api.GetForegroundWindow.side_effect = [42, 43]
        with self.assertRaisesRegex(Mismatch, "^changed-foreground-app$"):
            address.caption_point(123, points)

    def test_invalid_caption_coordinate_never_probes_desktop(self):
        hit = Mock()
        for n in (-1, 32768, True, 1.5):
            with self.assertRaisesRegex(Mismatch, "^invalid-toolbar-point$"):
                address.find_caption([[90, 138, n]], hit)
        hit.assert_not_called()

    def test_driver_step_keeps_only_fixed_operation_and_category(self):
        for reason, suffix in (("javascript error", "-javascript-error"),
                               ("no such window", "-no-such-window"), ("private", "")):
            with self.assertRaisesRegex(ControlUnavailable, "^activate-address-copy" + suffix + "$"):
                with address.driver_step("activate-address-copy"):
                    raise RuntimeError("WebDriver:ExecuteScript: " + str(dict(error=reason, message="private")))
        for error in (ControlUnavailable("offline"), Mismatch("wrong-copy")):
            with self.assertRaises(type(error)) as raised:
                with address.driver_step("verify-address-paste"):
                    raise error
            self.assertIs(raised.exception, error)

    def test_paste_rebinds_current_app_document_without_navigation(self):
        url = "http://127.0.0.1/sample/address"
        client = Mock()
        events = []
        client.context.side_effect = lambda mode: events.append(mode)
        client.switch.side_effect = lambda handle: events.append(handle)
        client.script.side_effect = [True, True, ["panel", "live-app"], True, url]
        address.bind_address_content(client, url)
        self.assertEqual(events, ["content", "live-app"])
        self.assertIn("getIdForBrowser(gb.selectedBrowser)", client.script.call_args_list[2].args[0])
        self.assertIn("visibilityState", client.script.call_args_list[3].args[0])
        client.navigate.assert_not_called()
        client.handles.assert_not_called()

    def test_paste_rejects_changed_app_missing_binding_or_wrong_document(self):
        for replies, label in (([False], "wrong-address-before-paste"),
                               ([True, True, None], "missing-start-tab"),
                               ([True, True, ["panel", "live-app"], True, "about:blank"], "wrong-paste-target")):
            client = Mock()
            client.script.side_effect = replies
            with self.subTest(label=label), self.assertRaisesRegex(Mismatch, "^" + label + "$"):
                address.bind_address_content(client, "http://127.0.0.1/sample/address")
            client.navigate.assert_not_called()
            client.command.assert_not_called()

    def test_restart_requires_product_expansion_before_native_copy(self):
        url = "http://127.0.0.1/sample/address"
        for expands in (True, False):
            events = []
            def read(source):
                self.assertNotIn("field.select()", source)
                if "address-not-copied" in source:
                    events.append("reset")
                else:
                    self.assertIn("field.setSelectionRange(0, 0)", source)
                    self.assertIn("e.isTrusted", source)
                    self.assertIn("field.selectionStart === field.selectionEnd", source)
                    self.assertIn("e === collapsedEvent", source)
                    events.append("collapsed")
                return True

            def script(source, *args):
                if "popup.activateItem" in source:
                    self.assertEqual(args, ("restarted",))
                    self.assertIn('!field.hasAttribute("data-qa-expanded")', source)
                    events.append("copy" if expands else "refused")
                    return expands
                self.assertIn('state === "closed"', source)
                events.append("closed")
                return True

            client = Mock()
            client.script.side_effect = script
            with patch.object(address, "pointer", side_effect=lambda c, u, g: events.append(g)), \
                    patch("auto_apps.time.monotonic", side_effect=[0, 1, 22, 23]), \
                    patch("auto_apps.time.sleep"):
                if expands:
                    address.copy_address(client, url, "restarted", read)
                    self.assertEqual(events, ["reset", "collapsed", "menu", "copy", "closed"])
                else:
                    with self.assertRaisesRegex(Mismatch, "^copy-menu$"):
                        address.copy_address(client, url, "restarted", read)
                    self.assertEqual(events, ["reset", "collapsed", "menu", "refused"])

    def test_partial_menu_preserves_exact_drag_and_requires_copy(self):
        url = "http://127.0.0.1/sample/address"
        for result in ([2, 14], [0, len(url)], [3, 15], [2, 2], []):
            client = Mock()
            client.script.side_effect = [{"range": result, "ok": True}, True]
            with self.subTest(result=result), patch.object(address, "pointer") as pointer:
                expected = nullcontext() if result == [2, 14] else self.assertRaisesRegex(
                    Mismatch, "^changed-partial-selection$")
                with expected:
                    address.check_partial_menu(client, url, Mock(return_value=[2, 14]), [2, 14])
                pointer.assert_called_once_with(client, url, "partial-menu")
                self.assertEqual(client.script.call_count, 2 if result == [2, 14] else 1)

    def test_signed_restart_step_requires_collapsed_copy(self):
        original = tuple(TRACKED[KEY]["steps"][:5])
        self.assertEqual(address.copy_mode("restarted", original), "initial")
        extended = original + (address.RESTART_STEP,)
        self.assertEqual(address.copy_mode("initial", extended), "initial")
        self.assertEqual(address.copy_mode("restarted", extended), "restarted")
        with self.assertRaisesRegex(Mismatch, "unknown-address-copy-contract"):
            address.copy_mode("restarted", original + ("other operation",))

    def test_unavailable_copy_is_distinct_from_changed_range(self):
        for bounds, reason in ((None, "wrong-partial-field"), ([2, 14], "partial-copy-unavailable"),
                               ([0, 31], "changed-partial-selection")):
            client = Mock()
            client.script.return_value = {"range": bounds, "ok": False}
            with patch.object(address, "pointer"), self.assertRaisesRegex(Mismatch, reason):
                address.check_partial_menu(client, "http://127.0.0.1/sample/address",
                                           Mock(return_value=[2, 14]), [2, 14])

    def test_partial_menu_stops_before_input_if_drag_lost(self):
        for changed in ([2, 2], [3, 15], None):
            with self.subTest(changed=changed), patch.object(address, "pointer") as pointer:
                with self.assertRaisesRegex(Mismatch, "^lost-drag-selection$"):
                    address.check_partial_menu(Mock(), "http://127.0.0.1/sample/address",
                                               Mock(return_value=changed), [2, 14])
                pointer.assert_not_called()

    def test_copy_activation_error_stops_before_paste(self):
        client = Mock()
        def script(source, *args):
            if "const overlay" in source:
                return [True] * 7
            if "window.screenX" in source:
                return [60, 60]
            if "address-not-copied" in source or "field.select();" in source:
                return True
            if "popup.activateItem" in source:
                raise RuntimeError("WebDriver:ExecuteScript: {'error': 'javascript error', 'message': 'private'}")
            self.fail("unexpected browser operation")
        client.script.side_effect = script
        with patch.object(address, "check_partial_menu"), patch.object(address, "selection", side_effect=[[0, 3], [2, 14]]), \
                patch.object(address, "pointer"), \
                patch.object(address.time, "sleep"), self.assertRaisesRegex(
                    ControlUnavailable, "^activate-address-copy-javascript-error$"):
            address.exercise(Mock(), client, "http://127.0.0.1/sample/address", "initial")
        client.context.assert_not_called()
        client.command.assert_not_called()

    def test_waits_for_completed_stable_selection(self):
        read = Mock(side_effect=[None, None, [1, 2], [1, 5], [1, 5]])
        with patch.object(address, "pointer"), patch.object(address.time, "sleep"):
            self.assertEqual(address.selection(None, "url", read, "select"), [1, 5])
        self.assertEqual(read.call_count, 5)

    def test_each_observation_required_on_both_launches(self):
        stages = {p+"_"+k: True for p in ("initial", "restarted") for k in OBS}
        pairs = tuple(stages.items())
        self.assertEqual(check_stages(KEY, pairs), stages)
        for i, (name, _) in enumerate(pairs):
            for invalid in (pairs[:i] + pairs[i+1:], pairs + (pairs[i],),
                            tuple((stages | {name: False}).items()), tuple((stages | {name: 1}).items())):
                with self.subTest(missing=name), self.assertRaises(ValueError):
                    check_stages(KEY, invalid)
        with self.assertRaises(ValueError):
            check_stages(KEY, pairs + (("extra", True),))
