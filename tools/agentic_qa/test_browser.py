# SPDX-License-Identifier: MPL-2.0
"""Contract checks only. No mocked receipt qualifies a product."""
import base64
import json
from pathlib import Path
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
        return browser._case(0, CASE, PACKAGE, self.root / "floorp", None, self.root)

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
        self.assertEqual(json.loads((self.root / "0.json").read_text())["steps"], CASE["steps"])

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
            browser.execute(archive, None, dict(PACKAGE, sha256="a" * 64), [CASE], self.root)
        with self.assertRaises(ValueError):
            browser.execute(archive, None, dict(PACKAGE, target="macos-arm64"), [CASE], self.root)
        self.launch.assert_not_called()

    def test_only_prelaunch_display_failure_is_manual_eligible(self):
        with patch.dict(browser.os.environ, {}, clear=True), patch.object(browser.platform, "system", return_value="Linux"):
            row = self.run_case()
        self.assertEqual((row["status"], row["reason"], row["observed"]), ("blocked", "environment", {}))
        self.launch.assert_not_called()

    def test_bounded_rpc(self):
        client = Marionette.__new__(Marionette)
        client.buffer = b"9000000:"
        client.max_frame = 8 * 1024 * 1024
        with self.assertRaises(ValueError):
            client.receive()
