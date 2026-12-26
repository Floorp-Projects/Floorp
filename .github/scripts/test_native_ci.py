# SPDX-License-Identifier: MPL-2.0
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

from native_ci import changed_paths, event_requires_full_matrix, plan, platform_lines_changed


class NativePlanTest(unittest.TestCase):
    def test_merge_queue(self):
        folder = Path(__file__).parents[1] / "workflows"
        native = (folder / "colocated_runner_test.yml").read_text()
        product = (folder / "firefox_product_gate.yml").read_text()
        for workflow in (native, product):
            triggers = workflow.split("permissions:", 1)[0]
            self.assertIn("  merge_group:\n    types: [checks_requested]", triggers)
            self.assertIn("  pull_request:", triggers)
        self.assertIn("github.event.merge_group.base_sha", native)
        self.assertIn("if: github.event_name != 'pull_request' && github.event_name != 'merge_group'", native)
        self.assertIn("name: firefox-product-cohort (linux-x86_64)", product)

    def test_release_context_preserves_the_full_native_matrix_for_caller_events(self):
        for event in ("push", "pull_request", "merge_group"):
            with self.subTest(event=event):
                self.assertFalse(event_requires_full_matrix(event, False))
                self.assertTrue(event_requires_full_matrix(event, True))
        self.assertTrue(event_requires_full_matrix("workflow_dispatch", False))

    def test_native_ci_release_context_forces_full_matrix_output(self):
        scripts = Path(__file__).parent
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory, "github-output")
            env = dict(
                os.environ,
                GITHUB_EVENT_NAME="push",
                RELEASE_CONTEXT="true",
                BASE_SHA="0" * 40,
                GITHUB_OUTPUT=str(output),
            )
            run = subprocess.run(
                [sys.executable, str(scripts / "native_ci.py")],
                cwd=scripts,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            values = dict(
                line.split("=", 1) for line in output.read_text().splitlines()
            )
            self.assertEqual(values["full"], "true")
            self.assertIn("ubuntu-24.04-arm", json.loads(values["native"]))

    def test_colocated_workflow_forwards_explicit_release_context_to_native_planner(self):
        workflow = Path(__file__).parents[1] / "workflows/colocated_runner_test.yml"
        text = workflow.read_text()
        self.assertIn(
            "RELEASE_CONTEXT: ${{ inputs.release_context == true && 'true' || 'false' }}",
            text,
        )
        self.assertNotIn("github.event_name != 'workflow_call'", text)
        self.assertNotIn('github.event_name != "workflow_call"', text)
        self.assertNotIn("inputs.release_context != false", text)

    def test_featurehost_distribution_guard_uses_native_runner(self):
        workflow = Path(__file__).parents[1] / "workflows/colocated_runner_test.yml"
        text = workflow.read_text()
        step = text.split(
            "- name: Verify local-key FeatureHost distribution and production guard",
            1,
        )[1]
        self.assertIn("if: matrix.runner == 'ubuntu-24.04'", step)
        self.assertNotIn("matrix.platform", step)
        self.assertNotIn("browser_suite", step)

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
        with tempfile.TemporaryDirectory() as directory:
            def git(*args):
                return subprocess.check_output(
                    ["git", *args], cwd=directory, text=True,
                ).strip()

            git("init", "-q")
            path = Path(directory, "browser-features/pages-settings/a.css")
            path.parent.mkdir(parents=True)
            for content, expected in (("a", None), ("b", False),
                                      ("@media (-moz-platform: macos) {}", True),
                                      ("c", True)):
                path.write_text(content)
                git("add", ".")
                git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
                    "commit", "-qm", "fixture")
                if expected is not None:
                    base = git("rev-parse", "HEAD^")
                    self.assertEqual(platform_lines_changed(base, directory), expected)

    def test_mac_runs_all_layers(self):
        workflow = Path(__file__).parents[1] / "workflows/colocated_runner_test.yml"
        job = workflow.read_text().split("  macos-integration:", 1)[1].split("  macos-gate:", 1)[0]
        step = job.split("- name: Run all colocated integration tests", 1)[1].split("- name:", 1)[0]
        self.assertIn("deno task test --layer all", step)
        for override in ("--near", "continue-on-error", "if:", "|| true"):
            self.assertNotIn(override, step)

    def test_required_check(self):
        workflow = Path(__file__).parents[1] / "workflows/colocated_runner_test.yml"
        gate = workflow.read_text().split("  macos-gate:", 1)[1].split("\n\n", 1)[0]
        script = textwrap.dedent(gate.split("run: |", 1)[1])
        states = ("success", "failure", "cancelled", "skipped")
        for smoke, required, result in itertools.product(states, ("true", "false", ""), states):
            with self.subTest(smoke=smoke, required=required, result=result):
                run = subprocess.run(
                    ["bash", "-e", "-c", script], capture_output=True,
                    env=dict(SMOKE=smoke, REQUIRED=required, RESULT=result),
                )
                expected = smoke == "success" and (required, result) in (
                    ("true", "success"), ("false", "skipped"),
                )
                self.assertEqual(run.returncode == 0, expected)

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
