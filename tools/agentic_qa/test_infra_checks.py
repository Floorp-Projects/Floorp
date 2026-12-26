# SPDX-License-Identifier: MPL-2.0
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import infra_checks as infra
from test_workflows import workflow


class Measurement(unittest.TestCase):
    def test_fixture_output_is_isolated(self):
        def emit():
            for key in ("GITHUB_STEP_SUMMARY", "GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STATE"):
                Path(os.environ[key]).write_text("fixture", encoding="utf8")

        with tempfile.TemporaryDirectory() as tmp:
            summary = Path(tmp) / "summary"
            with patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(summary)):
                case = unittest.FunctionTestCase(emit)
                self.assertTrue(infra.measure([case], [case.id()]))
                self.assertEqual(os.environ["GITHUB_STEP_SUMMARY"], str(summary))
                self.assertFalse(summary.exists())

    def test_only_exact_success_counts(self):
        def ok():
            pass

        def fail():
            raise AssertionError

        def skip():
            raise unittest.SkipTest("fixture")

        for fn, good in ((ok, True), (fail, False), (skip, False)):
            with self.subTest(fn=fn):
                case = unittest.FunctionTestCase(fn)
                self.assertEqual(infra.measure([case], [case.id()]), good)
        case = unittest.FunctionTestCase(ok)
        self.assertFalse(infra.measure([], [case.id()]))
        self.assertFalse(infra.measure([case], ["other"]))
        self.assertFalse(infra.measure([case, case], [case.id()]))
        self.assertFalse(infra.measure([], []))

    def test_bad_binding_stops_before_execution(self):
        base, head, merge, tree = [c * 40 for c in "abcd"]
        with patch.object(infra, "git", side_effect=[merge, tree, base + " " + head, ""]):
            self.assertEqual(infra.bind("pull_request", base, head, merge)["tree"], tree)
        with patch.object(infra, "git", side_effect=[merge, tree, base, ""]):
            self.assertEqual(infra.bind("merge_group", base, merge, merge)["head"], merge)
        with patch.object(infra, "git", side_effect=[merge, tree, base, " M changed.py"]):
            with self.assertRaisesRegex(ValueError, "Tracked files"):
                infra.bind("merge_group", base, merge, merge)
        for event, b, h, rev in [
                ("pull_request", head, base, merge), ("pull_request", base, head, tree),
                ("pull_request", base, tree, merge), ("push", base, head, merge),
                ("merge_group", base, head, merge), ("pull_request", "", head, merge)]:
            with self.subTest(event=event, head=h), patch.object(
                    infra, "git", side_effect=[merge, tree, base + " " + head]):
                with self.assertRaises(ValueError):
                    infra.bind(event, b, h, rev)

    def test_unprivileged_for_all_changes(self):
        config = workflow("qa_infrastructure")
        self.assertEqual(set(config["on"]), {"workflow_call"})
        self.assertEqual(config["permissions"], {"contents": "read"})
        caller = workflow("colocated_runner_test")
        self.assertEqual(caller["permissions"], {"contents": "read"})
        self.assertEqual(caller["jobs"]["infrastructure"], {
            "if": "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
            "uses": "./.github/workflows/qa_infrastructure.yml",
        })
        for event in ("pull_request", "merge_group"):
            self.assertFalse({"paths", "paths-ignore"} & set(caller["on"][event] or {}))
        filters = workflow("agentic_qa_queue")["on"]["workflow_run"]["workflows"]
        self.assertIn(caller["name"].replace("+", r"\+"), filters)
        job = config["jobs"]["measure"]
        for key in ("if", "continue-on-error", "environment"):
            self.assertNotIn(key, job)
        self.assertNotIn("secrets.", str(job))
        self.assertEqual(job["steps"][0]["with"]["persist-credentials"], "false")
        self.assertIn("python3 -B tools/agentic_qa/infra_checks.py",
                      [step.get("run") for step in job["steps"]])
