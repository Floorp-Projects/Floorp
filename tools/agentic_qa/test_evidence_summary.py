# SPDX-License-Identifier: MPL-2.0
"""Keep trial, manual and automated evidence distinct in Actions."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from evidence_summary import write_summary
from test_contract import BASE, HEAD, TARGET, plan_for


class Summary(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "step.md"
        self.enterContext(patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(self.path)))
        self.plan = plan_for("stable")
        self.receipts = {t: {"artifact": 800 + i, "digest": "sha256:" + "d" * 64}
                         for i, t in enumerate(sorted(self.plan["candidates"]))}
        self.report = dict(manual=[], investigate=[], results=[
            dict(target=t, status="pass", duration_ms=17) for t in self.receipts
        ])

    def test_published_package_is_never_described_as_a_candidate_approval(self):
        self.plan.update(mode="release-trial", workflow_head="c" * 40,
                         manual_not_run=[dict(key="workspaces.upgrade-workspace-backup", required=True,
                                              targets=sorted(self.receipts))])
        for build in self.plan["candidates"].values():
            build["asset"] = build.pop("artifact")
        write_summary(self.plan, self.report, self.receipts)
        text = self.path.read_text()
        self.assertIn("Unaudited trial of published Stable packages", text)
        self.assertIn("Required manual case not run", text)
        self.assertIn("workspaces.upgrade-workspace-backup", text)
        self.assertIn(", ".join(sorted(self.receipts)), text)
        self.assertIn(f"Tested build `{HEAD}`", text)
        self.assertIn(f"Previous Stable `{BASE}`", text)
        self.assertIn("Trial implementation `" + "c" * 40 + "`", text)
        self.assertEqual(text.count("Release asset "), 5)
        self.assertEqual(text.count("| 1 / 2 | 17 |"), 5)
        self.assertIn("do not authorize", text)

    def test_manual_and_optional_rows_never_inflate_automatic_passes(self):
        self.report["manual"].append({"observed": "private text", "screenshot": "private image"})
        self.report["investigate"].append([TARGET, "optional", "blocked"])
        for status in ("manual-required", "blocked"):
            self.report["results"].append(dict(
                target=TARGET, status=status, duration_ms=50, observed="private message"))
        write_summary(self.plan, self.report, self.receipts)
        text = self.path.read_text()
        self.assertIn("Stable observations before final review", text)
        self.assertIn("Separate manual confirmations 1", text)
        self.assertIn("Optional results to investigate 1", text)
        self.assertEqual(text.count("| 1 / 3 | 17 |"), 1)
        self.assertNotIn("private", text)

    def test_large_release_shows_coverage_without_printing_patch_content(self):
        self.plan["audit"]["comparison"] = dict(paths=1441, excerpts=108, digest="b" * 64, limits="private")
        write_summary(self.plan, self.report, self.receipts)
        text = self.path.read_text()
        self.assertIn("1441 paths, 108 patch excerpts", text)
        self.assertIn("b" * 64, text)
        self.assertNotIn("private", text)
