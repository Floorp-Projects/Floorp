#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Exercise the packaged FeatureHost runner without starting a browser."""

from contextlib import redirect_stdout
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import socket
import ssl
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit


TOOLS = Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("final_feature_host", TOOLS / "test-final-feature-host.py")
qa = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qa)
MODES = ["production", "dev", "test"]
PRIVATE = "https://example.invalid/private"


class FinalFeatureHostTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.browser = self.root / "floorp"
        self.browser.write_bytes(b"mock executable")
        self.record = json.loads((TOOLS / "qa3/evidence/fixtures/inputs/final-package-native-verification.json")
                                 .read_text(encoding="utf-8"))
        self.record["target_key"] = "linux"
        self.record["floorp_package"]["artifact_name"] = "noraneko-linux-x86_64-installer"
        self.args = [
            "--browser", str(self.browser), "--native-record", str(self.root / "native.json"),
            "--expected-floorp-version", "13.1.0", "--expected-firefox-version", self.record["firefox_version"],
            "--expected-head", self.record["floorp"]["head_sha"], "--output", str(self.root / "out"),
        ]
        identity = dict(version=self.record["firefox_version"], appBuildID=self.record["app_build_id"],
                        platformBuildID=self.record["platform_build_id"], floorpVersion="13.1.0",
                        buildID2=self.record["build_id2"], startupMode="production", channel="custom-qa",
                        httpLoaderAllowed=False, sandboxLevel=4)
        totals = dict(evaluations=0, launches=0, publications=0, acquisitionDenials=3)
        checks = ["no children", PRIVATE] + ["no Core tab identity after TabOpen and flush for " + mode
                                            for mode in MODES]
        self.result = dict(status="passed", identity=identity, checks=checks, modes=MODES,
                           modeResults=[dict(totals, mode=mode, acquisitionDenials=1) for mode in MODES], **totals)
        self.probe = self.root / "feature_host_final_probe.js"
        self.gates = self.root / "feature_host_window_policy_gates.js"
        self.probe.write_text("export async function runFinalProbe() {}", encoding="utf-8")
        self.gates.write_text("export async function checkBuiltinGates() {}", encoding="utf-8")
        self.script = "async function checkBuiltinGates() {}\nasync function runFinalProbe() {}\n" + qa.INVOKE
        self.helper = Mock()
        self.helper.unused_port.return_value = 2828
        self.helper.wait_for.side_effect = lambda label, callback, timeout: callback()
        self.host = self.helper.HostProcess.return_value
        self.host.pid = 123
        self.host.verified = True
        self.host.poll.return_value = None
        self.host.identity = self.host._matching_identity.return_value = (123, "time", "browser")
        self.host.returncode = -15
        self.host.is_requested_exit.return_value = True
        self.client = self.helper.Marionette.return_value
        self.client.command.side_effect = self.command
        self.attempt = False
        for p in (patch.object(qa, "SOURCE", self.root), patch.object(qa, "runtime_helpers", return_value=self.helper),
                  patch.object(qa.platform, "system", return_value="Linux"),
                  patch.object(qa.platform, "machine", return_value="x86_64"), patch.dict(qa.os.environ, clear=True)):
            p.start()
            self.addCleanup(p.stop)

    def command(self, name, params):
        if name == "WebDriver:SetTimeouts":
            return {}
        self.assertEqual(name, "WebDriver:ExecuteAsyncScript")
        self.assertEqual(params["script"], self.script)
        origin, = params["args"]
        self.assertRegex(origin, r"^https://127\.0\.0\.1:[0-9]+$")
        profile = self.helper.HostProcess.call_args.args[2]
        self.prefs = (profile / "user.js").read_text(encoding="utf-8")
        if self.attempt:
            with socket.create_connection(("127.0.0.1", urlsplit(origin).port), timeout=2) as sock:
                with self.assertRaises(OSError):
                    ssl.create_default_context().wrap_socket(sock, server_hostname="127.0.0.1")
        return {"value": self.result}

    def invoke(self, expected):
        (self.root / "native.json").write_text(json.dumps(self.record), encoding="utf-8")
        with redirect_stdout(io.StringIO()) as output:
            code = qa.main(self.args)
        self.assertEqual(code, 0 if expected else 1, output.getvalue())
        text = Path(json.loads(output.getvalue())["report"]).read_text(encoding="utf-8")
        self.assertNotIn(PRIVATE, text + output.getvalue())
        report = json.loads(text)
        self.assertEqual(report["status"], "passed" if expected else "failed")
        return report

    def test_owned_probe_and_profile(self):
        report = self.invoke(True)
        self.assertEqual(report["commit"], self.args[9])
        self.assertEqual(report["probeSha256"], hashlib.sha256(self.script.encode()).hexdigest())
        self.assertEqual(report["executableSha256"], hashlib.sha256(self.browser.read_bytes()).hexdigest())
        self.assertEqual(report["modeResults"], self.result["modeResults"])
        self.assertEqual(report["identity"], self.result["identity"])
        self.assertEqual(report["tabIdentityDenials"], 3)
        self.assertEqual(report["listenerControl"], 1)
        self.assertEqual(report["connections"], 0)
        self.host.verify_session.assert_called_once_with(self.client.session)
        self.host.close.assert_called_once()
        self.client.close.assert_called_once()
        for feature in ("findbar_placement", "back_button_visibility", "forward_button_visibility",
                        "multirow_newtab", "tab_strip_wheel_guard"):
            for kind in ("feature", "process"):
                self.assertIn(f'user_pref("nora.dev.{feature}_{kind}", true);', self.prefs)
        for key in ("hub_panel_menu_process", "hub_menu_feature", "hub_menu_manual_host", "workspace_tab_session",
                    "tab_session_identity"):
            self.assertIn(f'user_pref("nora.dev.{key}", true);', self.prefs)
        self.assertIn('user_pref("floorp.workspaces.enabled", true);', self.prefs)
        self.assertIn('user_pref("dom.ipc.processPrelaunch.enabled", false);', self.prefs)
        for key in ("nora.startup.mode", "allow_http_loader", "security.chrome_baseline_csp"):
            self.assertNotIn(key, self.prefs)

    def test_attempt_even_when_tls_fails(self):
        self.attempt = True
        report = self.invoke(False)
        self.assertEqual(report["connections"], 1)
        self.client.close.assert_called_once()
        self.host.close.assert_called_once()

    def test_missing_or_inconsistent_source_never_launches(self):
        original = self.record
        for key, value in (
            ("schema_version", 1), ("verification.status", "failed"), ("verification.method", ""),
            ("floorp.head_sha", "0" * 40), ("floorp.repository", "other"), ("floorp.workflow_run_id", False),
            ("runtime.repository", "other"), ("runtime.head_sha", "a" * 39), ("runtime.artifact_id", -1),
            ("runtime.artifact_digest", "sha256:" + "g" * 64), ("runtime.workflow_run_id", 0),
            ("runtime.expected_build_id", ""), ("platform_build_id", ""), ("app_build_id", "20260101000000"),
            ("build_id2", ""), ("target_key", "windows"), ("native_arch", "aarch64"),
            ("floorp_package.artifact_digest", ""), ("floorp_package.artifact_name", ""),
            ("floorp_package.unsigned", True), ("floorp_package.unsigned", 0), ("floorp_package.artifact_id", True),
            ("firefox_version", "1.0"),
        ):
            with self.subTest(key=key, value=value):
                self.record = copy.deepcopy(original)
                keys = key.split(".")
                (self.record[keys[0]] if len(keys) > 1 else self.record)[keys[-1]] = value
                self.invoke(False)
        self.record = original
        self.record["floorp"]["head_sha"] = self.args[9] = "A" * 40
        self.invoke(False)
        self.helper.HostProcess.assert_not_called()

    def test_sandbox_and_missing_or_repeated_probe_block_launch(self):
        with patch.dict(qa.os.environ, {"MOZ_DISABLE_CONTENT_SANDBOX": "1"}):
            self.invoke(False)
        for path in (self.probe, self.gates):
            original = path.read_text(encoding="utf-8")
            for count in (0, 2):
                path.write_text(original * count, encoding="utf-8")
                self.invoke(False)
            path.write_text(original, encoding="utf-8")
        self.helper.HostProcess.assert_not_called()

    def test_native_v2_objects_are_closed_before_launch(self):
        for path in ("", "runtime", "floorp", "floorp_package", "verification"):
            with self.subTest(path=path):
                obj = self.record[path] if path else self.record
                obj["unexpected"] = PRIVATE
                try:
                    self.invoke(False)
                finally:
                    del obj["unexpected"]
        self.helper.HostProcess.assert_not_called()

    def test_native_package_targets(self):
        for platform, arch, target, name in (
            ("Linux", "x86_64", "linux", "linux-x86_64"),
            ("Linux", "aarch64", "linuxAarch64", "linux-aarch64"),
            ("Windows", "AMD64", "windows", "windows-x86_64"),
            ("Darwin", "x86_64", "mac", "mac-universal"),
            ("Darwin", "arm64", "mac", "mac-universal"),
        ):
            with self.subTest(platform=platform, arch=arch), patch.object(qa.platform, "system", return_value=platform), \
                    patch.object(qa.platform, "machine", return_value=arch):
                self.record["target_key"] = target
                self.record["native_arch"] = "aarch64" if arch in ("arm64", "aarch64") else "x86_64"
                self.record["floorp_package"]["artifact_name"] = f"noraneko-{name}-installer"
                qa.validate_record(self.record, Mock(expected_head=self.args[9], expected_floorp_version="13.1.0",
                                                    expected_firefox_version=self.record["firefox_version"]))

    def test_missing_or_mismatched_observations_fail(self):
        def rejects(result):
            with self.assertRaises(ValueError):
                qa.validate_result(result, self.record, "13.1.0")
        for key in self.result:
            rejects({k: v for k, v in self.result.items() if k != key})
        for key in self.result["identity"]:
            result = copy.deepcopy(self.result)
            del result["identity"][key]
            rejects(result)
        for key, value in (("startupMode", "test"), ("httpLoaderAllowed", 0), ("sandboxLevel", True),
                           ("sandboxLevel", 0), ("channel", PRIVATE), ("appBuildID", "1"),
                           ("platformBuildID", "1"), ("floorpVersion", "other"), ("buildID2", "different"),
                           ("version", "1.0")):
            rejects(dict(self.result, identity=dict(self.result["identity"], **{key: value})))
        for key, value in (("status", "failed"), ("checks", []), ("checks", [""]), ("modes", MODES[:2]),
                           ("launches", False), ("publications", 1), ("evaluations", 1), ("acquisitionDenials", 2)):
            rejects(dict(self.result, **{key: value}))
        for key in self.result["modeResults"][0]:
            result = copy.deepcopy(self.result)
            result["modeResults"][1][key] = True
            rejects(result)

    def test_complete_tab_identity_denials_required(self):
        for mode in MODES:
            marker = "no Core tab identity after TabOpen and flush for " + mode
            for copies in (0, 2):
                with self.subTest(mode=mode, copies=copies):
                    checks = self.result["checks"].copy()
                    checks.remove(marker)
                    checks.extend([marker] * copies)
                    with self.assertRaisesRegex(qa.Rejected, "tab-identity"):
                        qa.validate_result(dict(self.result, checks=checks), self.record, "13.1.0")

    def test_error_does_not_escape_and_owned_host_is_closed(self):
        self.client.command.side_effect = RuntimeError(PRIVATE)
        self.client.close.side_effect = OSError(PRIVATE)
        self.invoke(False)
        self.host.close.assert_called_once()

    def test_session_ownership_before_chrome_access(self):
        self.host.verify_session.side_effect = RuntimeError(PRIVATE)
        self.invoke(False)
        self.client.context.assert_not_called()
        self.host.close.assert_called_once()

    def test_identity_change_or_abnormal_exit_fails_the_run(self):
        self.host._matching_identity.return_value = None
        self.invoke(False)
        self.host._matching_identity.return_value = self.host.identity
        self.host.is_requested_exit.return_value = False
        self.invoke(False)
        self.assertEqual(self.host.close.call_count, 2)


if __name__ == "__main__":
    unittest.main()
