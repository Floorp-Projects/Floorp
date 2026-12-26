# SPDX-License-Identifier: MPL-2.0
import tempfile
import unittest
from pathlib import Path

import windows_tree
from test_check_windows_signing import fixture


class Inventory(unittest.TestCase):
    def test_signed_tree(self):
        with tempfile.TemporaryDirectory() as temp:
            before = Path(temp) / "before"
            after = Path(temp) / "after"
            for root in (before, after):
                (root / "core/sub").mkdir(parents=True)
                for name in (
                    "setup.exe",
                    "core/updater.exe",
                    "core/floorp-daylight.exe",
                    "core/sub/extra.DLL",
                ):
                    (root / name).write_bytes(fixture(root == after))
                (root / "core/vendor.dll").write_bytes(fixture(True))
                (root / "core/build").write_text("product")
            windows_tree.verify(before, after)
            for name in ("core/sub/extra.DLL", "core/vendor.dll", "core/build"):
                file = after / name
                original = file.read_bytes()
                file.write_bytes(
                    fixture(False) if name.endswith("DLL") else original + b"x"
                )
                self.assertRaises(ValueError, windows_tree.verify, before, after)
                file.write_bytes(original)
            (after / "core/spare.exe").write_bytes(fixture(True))
            self.assertRaises(ValueError, windows_tree.verify, before, after)
            (before / "core/floorp.exe").write_bytes(fixture(True))
            self.assertRaises(ValueError, windows_tree.inventory, before)
