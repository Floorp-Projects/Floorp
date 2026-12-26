# SPDX-License-Identifier: MPL-2.0
"""Exercise the capped comparison with two actual Git trees and an unrelated working copy."""
from contextlib import chdir
from copy import deepcopy
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from contract import digest
import stable_diff


class StableComparison(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        cls.directory = directory

        def git(*args):
            return subprocess.check_output(
                ["git", "-c", "user.email=tests@example.invalid", "-c", "user.name=QA", *args],
                cwd=directory, env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1"},
            ).strip().decode()

        git("init", "--quiet")
        cls.page = [{"filename": f"archive/{i:03d}.md", "status": "removed"} for i in range(300)]
        (directory / "archive").mkdir()
        for row in cls.page:
            (directory / row["filename"]).write_text("Notes\n")
        cls.name = "browser-features/chrome/common/tab list/index.ts"
        source = directory / cls.name
        source.parent.mkdir(parents=True)
        source.write_text("const oldSelection = 1;\n")
        (directory / "untouched").write_text("no change")
        (directory / "old file").write_text("moved")
        (directory / "mode").write_text("mode")
        git("add", ".")
        git("commit", "-qm", "Previous")
        cls.base = git("rev-parse", "HEAD")
        for row in cls.page:
            (directory / row["filename"]).unlink()
        source.write_text("const newSelection = 2;\n")
        (directory / "old file").rename(directory / "new file")
        (directory / "binary").write_bytes(b"\x00sample")
        (directory / "large").write_bytes(b"1" * (256 * 1024 + 1))
        git("add", "-A")
        git("update-index", "--chmod=+x", "mode")
        git("commit", "-qm", "Current")
        cls.head = git("rev-parse", "HEAD")
        source.write_text("uncommitted local text\n")

    def setUp(self):
        self.enterContext(chdir(self.directory))

    def compare(self, page=None):
        return stable_diff.complete(self.base, self.head, self.page if page is None else page)

    def test_full_tree_includes_changes_outside_first_page(self):
        page = deepcopy(self.page)
        page[0] = dict(filename="new file", previous_filename="old file", status="renamed")
        result = self.compare(page)
        stable_diff.validate(result, self.base, self.head)
        files = {row["path"]: row for row in result["diff"]}
        self.assertEqual(len(files), 306)
        self.assertIn("archive/000.md", files)
        self.assertEqual(files["new file"]["status"], "added")
        self.assertEqual(files["old file"]["status"], "removed")
        self.assertEqual(files["mode"]["status"], "modified")
        self.assertNotIn("untouched", files)
        self.assertIn("+const newSelection", files[self.name]["patch"])
        self.assertNotIn("uncommitted", files[self.name]["patch"])
        self.assertNotIn("patch", files["binary"])
        self.assertNotIn("patch", files["large"])
        self.assertLessEqual(result["comparison"]["excerpts"], stable_diff.MAX_EXCERPTS)
        expected = digest({"base": self.base, "head": self.head, "diff": result["diff"]})
        self.assertEqual(result["comparison"]["digest"], expected)

    def test_missing_history_and_wrong_head_stop(self):
        for base, head in (("e" * 40, self.head), (self.base, "b" * 40),
                           (self.head, self.head), (self.base, "HEAD")):
            with self.subTest(base=base, head=head), self.assertRaises(ValueError):
                stable_diff.complete(base, head, self.page)

    def test_partial_inventory_never_proceeds(self):
        with patch.object(stable_diff, "MAX_PATHS", 300), self.assertRaisesRegex(ValueError, "path budget"):
            self.compare()
        with self.assertRaises(ValueError):
            self.compare(self.page[:-1])
        with patch.object(stable_diff, "_git", return_value=b"truncated"), self.assertRaises(ValueError):
            stable_diff._tree(self.head)

    def test_conflicting_api_page_rejected(self):
        for first in (self.page[-1], dict(filename="untouched", status="modified"),
                      dict(filename=self.name, status="removed"), dict(filename="missing", status="modified"),
                      dict(filename="new file", previous_filename="untouched", status="renamed")):
            with self.subTest(first=first), self.assertRaisesRegex(ValueError, "disagree"):
                self.compare([first] + self.page[1:])

    def test_large_comparison_cannot_change_between_intake_and_audit(self):
        with patch.object(stable_diff, "MAX_EXCERPTS", 1):
            result = self.compare()
        for change in (lambda d: d["diff"].pop(),
                       lambda d: d["comparison"].update(head=self.base),
                       lambda d: d["diff"][0].update(patch="different"),
                       lambda d: d["comparison"].update(digest="a" * 64),
                       lambda d: d.pop("comparison")):
            altered = deepcopy(result)
            change(altered)
            with self.assertRaisesRegex(ValueError, "changed Stable"):
                stable_diff.validate(altered, self.base, self.head)


class SmallComparison(unittest.TestCase):
    def test_recover_unabridged_source_and_reject_missing_paths(self):
        with tempfile.TemporaryDirectory() as directory, chdir(directory):
            def git(*args):
                return subprocess.check_output(
                    ["git", "-c", "user.email=tests@example.invalid", "-c", "user.name=QA", *args],
                    env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1"}).strip().decode()

            git("init", "-q")
            source = Path("tabs.ts")
            source.write_text("old")
            git("add", ".")
            git("commit", "-qm", "before")
            base = git("rev-parse", "HEAD")
            source.write_text("// Binary files " * 350 + "\nrestoreSelected();\n")
            git("commit", "-qam", "after")
            head = git("rev-parse", "HEAD")
            source.write_text("uncommitted")
            with self.assertRaisesRegex(ValueError, "inventory"):
                stable_diff.complete_patches(base, head, [])
            row = dict(path="tabs.ts", patch="...", incomplete=True)
            stable_diff.complete_patches(base, head, [row])
            self.assertFalse(row["incomplete"])
            self.assertIn("+restoreSelected();", row["patch"])
            self.assertNotIn("uncommitted", row["patch"])
            for missing in ({}, {"patch": None}, {"patch": " "}):
                with self.subTest(missing=missing), self.assertRaisesRegex(ValueError, "patch text"):
                    stable_diff.complete_patches(base, head, [dict(path="tabs.ts", incomplete=False, **missing)])
            missing = dict(path="tabs.ts", incomplete=True)
            stable_diff.complete_patches(base, head, [missing])
            self.assertEqual(missing, row)
