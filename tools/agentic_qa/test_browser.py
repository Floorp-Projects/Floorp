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
    def test_only_windows_drive_letter_reaches_product(self):
        with patch.object(browser.platform, "system", return_value="Windows"):
            for drive in ("C:", "z:", "", "C:/path", "X: extra", "X:\n"):
                with patch.dict(browser.os.environ, {"SYSTEMDRIVE": drive, "WINDSURF_API_KEY": "fixture",
                                                     "GITHUB_TOKEN": "fixture", "GITHUB_ENV": "file"}, clear=True):
                    self.assertEqual(browser._env(), {"SYSTEMDRIVE": drive} if drive in ("C:", "z:") else {})
        with patch.object(browser.platform, "system", return_value="Darwin"), \
                patch.dict(browser.os.environ, SYSTEMDRIVE="C:"):
            self.assertNotIn("SYSTEMDRIVE", browser._env())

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

    def test_windows_guest_must_be_idle_before_one_launch(self):
        with patch.object(browser.platform, "system", return_value="Windows"), patch.dict(
                browser.os.environ, GITHUB_ACTIONS="true", RUNNER_ENVIRONMENT="github-hosted",
                QA_OFFLINE="Windows", GH_TOKEN="fixture"), patch.object(browser.subprocess, "run") as sample:
            for code, output in ((1, b"0"), (0, b""), (0, b"private")):
                sample.return_value = Mock(returncode=code, stdout=output)
                with self.assertRaisesRegex(browser.ControlUnavailable, "^windows-guest-busy$"):
                    with browser._browser(self.root / "floorp", self.root, 1255, PACKAGE, []):
                        self.fail("unverified guest")
            self.launch.assert_not_called()
            self.assertNotIn("GH_TOKEN", sample.call_args.kwargs["env"])
            sample.return_value = Mock(returncode=0, stdout=b"2\r\n")
            self.assertEqual(self.run_case()["status"], "pass")
            self.launch.assert_called_once()
            sample.reset_mock()
            with patch.dict(browser.os.environ, RUNNER_ENVIRONMENT="self-hosted"):
                browser._windows_guest_idle()
            sample.assert_not_called()

    def test_product_does_not_inject_a_startup_url(self):
        self.assertEqual(self.run_case()["status"], "pass")
        self.assertIs(self.launch.call_args.kwargs["open_blank"], False)

    def test_windows_panel_starter_is_seeded_once_outside_restart_overrides(self):
        def inspect_profile(binary, profile, *args):
            seed = profile / "prefs.js"
            self.profiles.append((seed.read_text() if seed.exists() else "", (profile / "user.js").read_text()))
            raise TimeoutError()

        self.profiles = []
        for os_name, key, seeded in (("Windows", "panel-sidebar.restored-tabs", True),
                                     ("Windows", "panel-sidebar.vertical-tabs", True),
                                     ("Windows", "explore.interaction", True),
                                     ("Linux", "explore.interaction", False),
                                     ("Windows", "common.smoke", False),
                                     ("Linux", "panel-sidebar.restored-tabs", False)):
            case = dict(CASE, key=key, steps=["startup", "navigate"])
            with self.subTest(os=os_name, key=key), patch.object(browser.platform, "system", return_value=os_name), \
                    patch.object(browser, "_browser", side_effect=inspect_profile):
                browser._case(len(self.profiles), case, PACKAGE, self.root / "floorp", None, self.root, "a" * 64)
                seed, overrides = self.profiles[-1]
                self.assertNotIn("browser.startup.", overrides)
                if seeded:
                    self.assertIn('user_pref("browser.startup.page", 1);', seed)
                    self.assertIn('user_pref("browser.startup.homepage", "about:robots");', seed)
                else:
                    self.assertEqual(seed, "")

    def test_navigation_timeout_preserves_delivery_evidence_even_if_context_reset_times_out(self):
        pages = browser.local_pages.Pages("http://127.0.0.1/first", "http://127.0.0.1/last",
                                          "http://127.0.0.1/other", [])
        pages.visits.append(pages.first)
        self.client.script.side_effect = [self.client.script.return_value, True, ["panel", "handle"], True]
        self.client.navigate.side_effect = TimeoutError("private " + pages.first)
        self.client.context.side_effect = [None, None, TimeoutError("private cleanup")]
        case = dict(CASE, steps=["startup", "navigate"], expect={"ready": True, "loaded": True})
        with patch.object(browser.local_pages, "serve") as serve:
            serve.return_value.__enter__.return_value = pages
            row = browser._case(0, case, PACKAGE, self.root / "floorp", None, self.root, "a" * 64)
        self.assertEqual(row["status"], "blocked")
        log = (self.root / "0.json").read_text()
        self.assertEqual(json.loads(log)["events"][-1], {"blocked": "navigate-first-request"})
        self.assertNotIn("private", log)
        self.assertNotIn(pages.first, log)
        self.client.navigate.assert_called_once_with(pages.first)

    def test_windows_release_delay_retries_only_cleanup(self):
        locked = PermissionError()
        locked.winerror = 32
        cleanup = browser.tempfile.TemporaryDirectory.cleanup
        calls = []

        def release(directory):
            calls.append(directory.name)
            if len(calls) == 1:
                raise locked
            cleanup(directory)

        with patch.object(browser.platform, "system", return_value="Windows"), \
             patch.object(browser.tempfile.TemporaryDirectory, "cleanup", release), \
             patch.object(browser.time, "sleep") as sleep:
            self.assertEqual(self.run_case()["status"], "pass")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], calls[1])
        self.assertFalse(Path(calls[0]).exists())
        self.launch.assert_called_once()
        sleep.assert_called_once_with(0.25)

    def test_persistent_cleanup_failure_preserves_original_failure_and_aborts(self):
        self.client.command.side_effect = [{"value": {"ready": False}}]
        denied = PermissionError()
        denied.winerror = 5
        profile = self.enterContext(tempfile.TemporaryDirectory())
        directory = Mock()
        directory.name = profile
        directory.cleanup.side_effect = denied
        with patch.object(browser.platform, "system", return_value="Windows"), \
             patch.object(browser.tempfile, "TemporaryDirectory", return_value=directory), \
             patch.object(browser.time, "sleep"), self.assertRaises(PermissionError):
            self.run_case()
        self.assertEqual(directory.cleanup.call_count, 6)
        self.assertEqual(json.loads((self.root / "0.json").read_text())["status"], "fail")
        self.launch.assert_called_once()

    def test_unrelated_cleanup_errors_are_immediate(self):
        directory = Mock()
        directory.cleanup.side_effect = PermissionError()
        with patch.object(browser.tempfile, "TemporaryDirectory", return_value=directory), \
             patch.object(browser.time, "sleep") as sleep, self.assertRaises(PermissionError):
            with browser._temporary_directory():
                pass
        sleep.assert_not_called()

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

    def test_first_and_restored_session_timeouts_are_distinct_and_terminal(self):
        for events, label in (([], "startup"), ([{"exit": 0}], "restart")):
            with self.subTest(label=label), patch.object(browser.native, "Marionette",
                    side_effect=TimeoutError("private path")) as connect:
                with self.assertRaisesRegex(browser.ControlUnavailable,
                                            "^" + label + "-marionette-session-timeout$"):
                    with browser._browser(self.root / "floorp", self.root, 1255, PACKAGE, events):
                        self.fail("No usable session")
                connect.assert_called_once()
                self.assertNotIn("private", str(events))

    def test_case_timeout_does_not_become_a_startup_failure(self):
        with self.assertRaises(TimeoutError):
            with browser._browser(self.root / "floorp", self.root, 1256, PACKAGE, []):
                raise TimeoutError("case")

    def test_settings_requires_the_ordinary_page_with_its_own_receipt(self):
        starter = browser.local_pages.Pages("http://127.0.0.1/first", "", "", [])
        with patch.object(browser, "_bind_start_tab") as bind:
            self.client.script.return_value = True
            with self.assertRaisesRegex(browser.Mismatch, "^wrong-settings-starter$"):
                browser._bind_settings_tab(self.client, starter)
            bind.assert_called_once()
            starter.visits.append(starter.first)
            self.client.script.return_value = False
            with self.assertRaisesRegex(browser.Mismatch, "^wrong-settings-starter$"):
                browser._bind_settings_tab(self.client, starter)
            self.client.script.return_value = True
            browser._bind_settings_tab(self.client, starter)
            self.assertEqual(bind.call_count, 3)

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

    def test_capture_outage_cannot_erase_observed_failure(self):
        self.client.command.side_effect = [
            {"value": {"ready": True}}, {"value": {"tab_roundtrip": False}}, RuntimeError("private")
        ]
        row = self.run_case()
        self.assertEqual(row["status"], "fail")
        self.assertIs(row["observed"]["tab_roundtrip"], False)
        self.assertNotIn("private", (self.root / "0.json").read_text())

    def test_transport_error_is_redacted(self):
        self.client.command.side_effect = RuntimeError("untrusted response")
        self.assertEqual(self.run_case()["status"], "blocked")
        self.assertNotIn("untrusted response", (self.root / "0.json").read_text())

    def test_nonzero_exit_is_not_success(self):
        self.host.returncode = 1
        self.assertEqual(self.run_case()["status"], "fail")

    def test_start_menu_registration_only_for_guest_edit_installation(self):
        package = self.root / "package.exe"
        package.touch()
        for i, (host, actions, requested, value) in enumerate([
                ("github-hosted", "true", True, "true"), ("github-hosted", "true", False, "false"),
                ("github-hosted", "false", True, "false"), ("self-hosted", "true", True, "false")]):
            with patch.dict(browser.os.environ, RUNNER_ENVIRONMENT=host, GITHUB_ACTIONS=actions), patch.object(
                    browser.platform, "system", return_value="Windows"), patch.object(
                    browser.subprocess, "run", side_effect=RuntimeError("stop before installation")) as launch:
                with self.assertRaisesRegex(RuntimeError, "stop before installation"):
                    browser._install(package, self.root / str(i), PACKAGE, native_shortcuts=requested)
                self.assertIn("/StartMenuShortcut=" + value + " ", launch.call_args.args[0])

    def test_wrong_platform_and_candidate_mismatch_stop_before_install(self):
        archive = self.root / "package.tar.xz"
        archive.write_bytes(b"other package")
        with self.assertRaises(ValueError):
            browser.execute(archive, None, dict(PACKAGE, sha256="a" * 64), [CASE], self.root, {})
        with self.assertRaises(ValueError):
            browser.execute(archive, None, dict(PACKAGE, target="macos-arm64"), [CASE], self.root, {})
        self.launch.assert_not_called()

    def test_prelaunch_display_failure_is_blocked(self):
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
        client.buffer = b"4:true2:[]"
        self.assertIs(client.receive(), True)
        self.assertEqual(client.receive(), [])


class NavigationTest(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.tab = ["start-panel", "selected-handle"]
        self.start = [True, self.tab, True]
        self.client.script.side_effect = lambda script, *args: (
            self.tab if "getIdForBrowser" in script else True)
        self.pages = browser.local_pages.Pages("http://127.0.0.1/first", "http://127.0.0.1/last",
                                               "http://127.0.0.1/other", [])
        self.pages.visits.extend([self.pages.first, self.pages.last])
        self.enterContext(patch.object(browser.local_pages, "serve")).return_value.__enter__.return_value = self.pages
        self.responses = [{"value": {"element-6066-11e4-a52e-4f735466cecf": "link"}}, {},
                          {"value": self.pages.last}]
        self.client.command.side_effect = self.responses

    def test_panel_home_must_be_visible_before_single_navigation(self):
        self.client.script.side_effect = [True, self.tab, False]
        with patch("settings_ui.time.monotonic", side_effect=range(0, 80, 8)), \
                patch("settings_ui.time.sleep"), self.assertRaisesRegex(
                    browser.Mismatch, "missing-visible-start-page"):
            browser._act(self.client, "navigate", "", check_home=True)
        probe = self.client.script.call_args.args[0]
        self.assertIn("location.href === 'about:robots'", probe)
        self.assertIn("document.visibilityState", probe)
        self.assertIn("document.readyState", probe)
        self.client.navigate.assert_not_called()
        self.client.command.assert_not_called()

    def test_wait_for_visible_link_without_repeating_a_click_or_navigation(self):
        self.client.script.side_effect = [*self.start, False, True, True, True]
        with patch("settings_ui.time.sleep") as sleep:
            self.assertEqual(browser._navigate(self.client), {"loaded": True})
        sleep.assert_called_once()
        self.client.navigate.assert_called_once_with(self.pages.first)
        self.assertEqual([c.args[0] for c in self.client.command.call_args_list],
                         ["WebDriver:FindElement", "WebDriver:ElementClick", "WebDriver:GetCurrentURL"])
        self.assertIn("getClientRects", self.client.script.call_args_list[3].args[0])
        self.assertIn("document.title", self.client.script.call_args_list[-2].args[0])
        self.assertEqual(self.client.script.call_args.args[1:], ("start-panel", self.pages.last))
        self.client.context.assert_called_with("chrome")

    def test_busy_tab_and_loading_document_must_settle_before_the_only_navigation(self):
        self.client.script.side_effect = [False, True, self.tab, False, True, True, True, True]
        with patch("settings_ui.time.sleep") as sleep:
            self.assertEqual(browser._navigate(self.client), {"loaded": True})
        self.assertEqual(sleep.call_count, 2)
        self.assertIn("isLoadingDocument", self.client.script.call_args_list[0].args[0])
        self.assertIn("readyState", self.client.script.call_args_list[3].args[0])
        self.client.navigate.assert_called_once_with(self.pages.first)

    def test_bind_selected_browser_before_reading_content_and_never_change_focus(self):
        self.assertEqual(browser._navigate(self.client), {"loaded": True})
        self.client.switch.assert_called_once_with("selected-handle")
        calls = [item[0] for item in self.client.mock_calls]
        self.assertLess(calls.index("switch"), calls.index("navigate"))
        self.assertIn("getIdForBrowser(gb.selectedBrowser)", self.client.script.call_args_list[1].args[0])
        self.assertIn("isLoadingDocument", self.client.script.call_args_list[1].args[0])
        native = Marionette.__new__(Marionette)
        native.command = Mock()
        native.switch("selected-handle")
        native.command.assert_called_once_with("WebDriver:SwitchToWindow",
                                               {"handle": "selected-handle", "focus": False})

    @patch("browser.time.sleep")
    def test_start_document_must_still_be_ready_at_binding(self, sleep):
        self.client.script.side_effect = [True, {"notReady": "loading"}, True, self.tab, True]
        self.assertEqual(browser._bind_start_tab(self.client), "start-panel")
        self.client.switch.assert_called_once_with("selected-handle")
        self.client.navigate.assert_not_called()
        sleep.assert_called_once_with(.15)

    @patch("browser.time.sleep")
    def test_changing_start_document_exhausts_original_budget_without_input(self, sleep):
        self.client.script.side_effect = [True, {"notReady": "stale"}] * 2
        with patch("browser.time.monotonic", side_effect=[0, 1, 14, 15]), self.assertRaisesRegex(
                browser.Mismatch, "^missing-idle-start-tab-stale$"):
            browser._bind_start_tab(self.client)
        self.client.switch.assert_not_called()
        self.client.navigate.assert_not_called()

    def test_missing_handle_and_failed_switch_never_use_another_tab(self):
        for invalid in (["start-panel", None], ["start-panel", ""], [None, "handle"], "handle", ["a"]):
            self.client.script.side_effect = [True, invalid]
            with self.subTest(tab=invalid), self.assertRaisesRegex(browser.Mismatch, "missing-start-tab"):
                browser._navigate(self.client)
            self.client.switch.assert_not_called()
        self.client.script.side_effect = self.start
        self.client.switch.side_effect = RuntimeError("private")
        with self.assertRaisesRegex(browser.ControlUnavailable, "^bind-start-tab$"):
            browser._navigate(self.client)
        self.client.switch.assert_called_once_with("selected-handle")
        self.client.handles.assert_not_called()
        self.client.navigate.assert_not_called()
        self.client.command.assert_not_called()
        self.client.context.assert_called_with("chrome")

    def test_foreground_document_failure_blocks_before_navigation_and_redacts_details(self):
        self.client.script.side_effect = [
            True, self.tab, RuntimeError("WebDriver:ExecuteScript: {'error': 'no such window', 'message': 'private'}")]
        with self.assertRaisesRegex(browser.ControlUnavailable, "^inspect-start-page-no-such-window$"):
            browser._navigate(self.client)
        for call in self.client.script.call_args_list[:2]:
            self.assertIn("currentWindowGlobal?.isCurrentGlobal", call.args[0])
        self.client.switch.assert_called_once_with("selected-handle")
        self.client.navigate.assert_not_called()
        self.client.command.assert_not_called()
        self.client.context.assert_called_with("chrome")

    def test_idle_timeout_reports_only_fixed_last_state_and_never_rebinds(self):
        for state in ("unlinked", "hidden", "pending", "inactive", "no-document", "stale", "loading",
                      "no-document-detached", "no-document-crashed", "no-document-startup",
                      "no-document-loading", "no-document-remote", "no-document-local",
                      "private URL", "no-document-private", 1):
            expected = "unknown" if state in ("private URL", "no-document-private", 1) else state
            self.client.script.side_effect = ["loading", state]
            with self.subTest(state=state), patch("browser.time.monotonic", side_effect=[0, 1, 14, 15]), \
                    patch("browser.time.sleep"), self.assertRaisesRegex(
                        browser.Mismatch, f"^missing-idle-start-tab-{expected}$"):
                browser._navigate(self.client)
            self.client.switch.assert_not_called()
            self.client.navigate.assert_not_called()
            self.client.command.assert_not_called()

    def test_settings_bind_only_the_selected_tab_before_any_navigation(self):
        self.client.script.side_effect = self.start
        browser._bind_settings_tab(self.client)
        self.client.switch.assert_called_once_with("selected-handle")
        self.client.context.assert_called_with("chrome")
        self.client.script.side_effect = [True, None]
        with self.assertRaisesRegex(browser.Mismatch, "missing-start-tab"):
            browser._bind_settings_tab(self.client)
        self.client.context.assert_called_with("chrome")
        self.client.switch.assert_called_once()
        self.client.navigate.assert_not_called()

    def test_stalled_launch_or_missing_selection_never_navigates(self):
        for replies, failure in (([False], "missing-idle-start-tab"), ([True, None], "missing-start-tab"),
                                 ([True, self.tab, False], "missing-visible-start-page")):
            self.client.script.side_effect = replies
            with self.subTest(label=failure), patch("settings_ui.time.monotonic", side_effect=range(0, 80, 8)), \
                    patch("settings_ui.time.sleep"), self.assertRaisesRegex(browser.Mismatch, failure):
                browser._navigate(self.client)
            self.client.navigate.assert_not_called()
            self.client.command.assert_not_called()
            self.client.context.assert_called_with("chrome")

    def test_first_navigation_error_records_only_a_fixed_delivery_label_and_never_retries(self):
        first = self.pages.first
        for visits, label in (([], "navigate-no-request"), ([first], "navigate-first-request"),
                              ([first, first], "navigate-unexpected-requests"),
                              ([self.pages.last], "navigate-unexpected-requests")):
            self.client.reset_mock()
            self.client.navigate.side_effect = RuntimeError("private text " + first)
            self.pages.visits[:] = visits
            with self.subTest(label=label), self.assertRaisesRegex(browser.ControlUnavailable, "^" + label + "$"):
                browser._navigate(self.client)
            self.client.navigate.assert_called_once_with(first)
            self.client.command.assert_not_called()
            self.client.context.assert_called_with("chrome")

    def test_timeout_reports_only_delivery_or_stage_without_retries(self):
        first = self.pages.first
        for visits, label in (([], "navigate-no-request"), ([first], "navigate-first-request"),
                              ([first, first], "navigate-unexpected-requests")):
            self.client.reset_mock()
            self.client.navigate.side_effect = TimeoutError("private " + first)
            self.pages.visits[:] = visits
            with self.subTest(label=label), self.assertRaisesRegex(browser.ControlUnavailable, "^" + label + "$"):
                browser._navigate(self.client)
            self.client.navigate.assert_called_once_with(first)
            self.client.command.assert_not_called()
            self.client.context.assert_called_with("chrome")

    def test_timeout_after_delivery_is_not_a_success_or_a_second_navigation(self):
        for label in ("click-local-link", "return-to-chrome", "inspect-selected-page"):
            error = TimeoutError("private " + self.pages.first)
            self.client.reset_mock()
            self.client.command.side_effect = [self.responses[0], error] if label == "click-local-link" else self.responses
            self.client.context.side_effect = [None, error] if label == "return-to-chrome" else None
            self.client.script.side_effect = [*self.start, True, True, error]
            with self.subTest(label=label), self.assertRaisesRegex(browser.ControlUnavailable, "^" + label + "$"):
                browser._navigate(self.client)
            self.client.navigate.assert_called_once_with(self.pages.first)
            self.assertEqual(self.client.command.call_count, 2 if label == "click-local-link" else 3)

    def test_background_or_replaced_tab_cannot_pass_with_the_right_url_and_receipts(self):
        self.client.script.side_effect = [*self.start, True, True, False]
        self.assertEqual(browser._navigate(self.client), {"loaded": False})
        script, panel, url = self.client.script.call_args.args
        self.assertIn("gb.selectedTab.linkedPanel", script)
        self.assertIn("gb.selectedBrowser.currentURI.spec", script)
        self.assertEqual((panel, url), ("start-panel", self.pages.last))

    def test_missing_link_never_clicks_or_passes(self):
        self.client.script.side_effect = [*self.start, False]
        with patch("settings_ui.time.monotonic", side_effect=range(0, 80, 8)), patch("settings_ui.time.sleep"):
            with self.assertRaisesRegex(browser.Mismatch, "missing-visible-local-link"):
                browser._navigate(self.client)
        self.client.command.assert_not_called()
        self.client.context.assert_called_with("chrome")

    def test_last_page_must_render_even_with_the_correct_url_and_receipts(self):
        self.client.script.side_effect = [*self.start, True, False]
        with patch("settings_ui.time.monotonic", side_effect=range(0, 80, 8)), patch("settings_ui.time.sleep"):
            with self.assertRaisesRegex(browser.Mismatch, "missing-visible-last-page"):
                browser._navigate(self.client)
        self.assertEqual(self.client.command.call_count, 3)
        self.client.context.assert_called_with("chrome")

    def test_navigation_failure_identifies_the_step_without_browser_text_or_retry(self):
        for index, label in enumerate(("find-local-link", "click-local-link", "read-local-url")):
            self.client.reset_mock()
            self.client.command.side_effect = [*self.responses[:index], RuntimeError("private")]
            with self.subTest(label=label), self.assertRaisesRegex(browser.ControlUnavailable, "^" + label + "$"):
                browser._navigate(self.client)
            self.assertEqual(self.client.command.call_count, index + 1)
            self.client.context.assert_called_with("chrome")

    def test_both_webdriver_and_the_exact_ordered_http_receipts_are_still_required(self):
        first, last = self.pages.first, self.pages.last
        for reported, visits in [(first, [first, last]), (last, [first]), (last, [first, last, last]),
                                 (last, [last, first])]:
            with self.subTest(reported=reported, visits=visits):
                self.client.command.side_effect = [*self.responses[:2], {"value": reported}]
                self.pages.visits[:] = visits
                self.assertEqual(browser._navigate(self.client), {"loaded": False})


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

    def test_restored_sidebar_requires_visible_controls_through_both_switches(self):
        program = """
        const assert = require("node:assert/strict");
        const act = new Function(require("node:fs").readFileSync(0, "utf8"));
        const marker = "about:robots#fixture";
        let clock = 0;
        Date.now = () => clock += 11000;
        async function exercise(control, defect, when) {
          let stage = 0;
          const node = name => {
            const affected = () => control === name && stage === when;
            return {
              checkVisibility: () => !(affected() && defect === "hidden"),
              getBoundingClientRect: () => ({
                width: affected() && defect === "width" ? 0 : 20,
                height: affected() && defect === "height" ? 0 : 200
              })
            };
          };
          const selected = {}, previous = {};
          const gb = {selectedTab: selected, tabContainer: {
            ...node("tabs"), verticalMode: true,
            advanceSelectedTab(delta) {
              stage++;
              gb.selectedTab = delta < 0 ? previous : selected;
              gb.selectedBrowser = {currentURI: {spec: delta < 0 ? marker + "-left" : marker},
                                    webProgress: {isLoadingDocument: false}};
            }
          }};
          const elements = {"vertical-tabs": {contains: t => t === gb.tabContainer},
                            "panel-sidebar-select-box": node("rail"), "panel-sidebar-box": {}};
          global.Services = {prefs: {getBoolPref: () => true}};
          global.window = {wrappedJSObject: {gBrowser: gb, document: {getElementById: id => elements[id]}}};
          return new Promise(done => act("restored-sidebar", marker, done));
        }
        (async () => {
          assert.deepEqual(await exercise(), {layout_restored: true, tab_switch: true});
          for (const control of ["rail", "tabs"])
            for (const defect of ["hidden", "width", "height"])
              for (const stage of [0, 1, 2])
                assert.deepEqual(await exercise(control, defect, stage),
                                 {layout_restored: stage !== 0, tab_switch: false});
        })().catch(e => { console.error(e); process.exitCode = 1; });
        """
        subprocess.run(["node", "-e", program], input=browser.ACTIONS, text=True, check=True, timeout=10)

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
