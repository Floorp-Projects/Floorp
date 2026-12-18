# SPDX-License-Identifier: MPL-2.0
import unittest
from unittest.mock import patch

from native_ci import changed_paths, plan


class NativePlanTest(unittest.TestCase):
    def test_ui_only(self):
        result = plan(["docs/a.md", "i18n/ja.ftl", "browser-features/pages-settings/a.css"])
        self.assertFalse(result["mac"])
        self.assertEqual(result["native"], ["ubuntu-24.04"])
        self.assertEqual(result["auth"], ["ubuntu-24.04"])

    def test_required_mac(self):
        for path in ("native/macos-app-shim/main.mm", "floorp-runtime.lock.json",
                     ".github/patches/floorp-runtime/common/a.patch", "tools/native/a.ts",
                     "browser-features/chrome/common/pwa/a.ts", ".github/workflows/a.yml",
                     "browser-features/skin/macos.css", "unknown"):
            self.assertTrue(plan(["docs/a.md", path])["mac"], path)

    def test_platform_logic_in_ui(self):
        self.assertTrue(plan(["browser-features/pages-settings/a.ts"],
                             platform_edits=True)["mac"])

    def test_windows(self):
        result = plan(["native/windows-profile-token/token.cpp"])
        self.assertFalse(result["mac"])
        self.assertIn("windows-latest", result["native"])
        self.assertIn("windows-latest", result["auth"])

    def test_full_and_fallback(self):
        self.assertTrue(plan([])["mac"])
        self.assertIn("windows-latest", plan([])["native"])
        result = plan(["docs/a.md"], full=True)
        self.assertTrue(result["mac"])
        self.assertIn("ubuntu-24.04-arm", result["native"])
        self.assertIn("windows-latest", result["native"])

    @patch("native_ci.subprocess.check_output")
    def test_rename(self, diff):
        diff.return_value = b"native/macos-app-shim/a.mm\0docs/new\nname.md\0"
        paths = changed_paths("a" * 40)
        self.assertIn("--no-renames", diff.call_args.args[0])
        self.assertEqual(len(paths), 2)
        self.assertTrue(plan(paths)["mac"])
