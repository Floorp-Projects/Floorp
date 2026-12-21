# SPDX-License-Identifier: MPL-2.0
"""Exercise product CLI boundaries with synthetic plans, never release evidence."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import call, patch

import product
from test_contract import ATTEMPT, HEAD, RUN, TARGET, plan_for


class Product(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(product, "WORK", self.root))
        self.enterContext(patch.object(product, "OUTPUT", self.root / "evidence"))
        self.enterContext(patch.dict(os.environ, dict(
            # The trial reads the real tracked inventory with git, including on Windows.
            PATH=os.environ.get("PATH", os.defpath),
            QA_KIND="gate", GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT=str(ATTEMPT),
            QA_TARGET=TARGET, GITHUB_EVENT_PATH=str(self.root / "event.json")), clear=True))
        self.fetch = self.enterContext(patch.object(product, "fetch_package"))
        self.execute = self.enterContext(patch("browser.execute"))

    def invoke(self, phase, plan):
        if plan["mode"] in ("pr", "stable"):
            plan.update(probe=plan["cases"][0], feedback=dict(action=plan["cases"][0]))
        (self.root / "plan.json").write_bytes(product.canonical(plan))
        os.environ["QA_PLAN_SHA"] = product.digest(plan)
        with patch("sys.argv", ["product.py", phase]):
            product.main()

    def test_trial_binds_head_attempt_and_separates_device_work(self):
        Path(os.environ["GITHUB_EVENT_PATH"]).write_bytes(product.canonical(
            {"pull_request": {"head": {"sha": HEAD}}}))
        builds = plan_for()["candidates"]
        metadata = dict(head_sha=HEAD, run_attempt=ATTEMPT)
        with patch.object(product.pr_build, "github_api", side_effect=[
                metadata, {}, dict(metadata, head_sha="b"*40), {}, dict(metadata, run_attempt=1), {}]), \
                patch.object(product.pr_build, "_candidates", return_value=builds) as candidates:
            plan = product.trial("pr-trial", RUN, ATTEMPT)
            for _ in range(2):
                with self.assertRaisesRegex(ValueError, "target changed"):
                    product.trial("pr-trial", RUN, ATTEMPT)
            candidates.assert_called_once()
        selected = [c for c in product.cases.local() if "pr" in c["modes"]]
        address = [c for c in plan["cases"] if c["key"] == "pwa.readonly-address"]
        self.assertEqual(len(address), 1)
        self.assertEqual(address[0]["automation"], "browser")
        self.assertIs(address[0]["required"], True)
        self.assertEqual(plan["cases"][:-3], [c for c in selected if c["automation"] != "device"])
        self.assertEqual([c["key"] for c in plan["cases"][-3:]], [
            "replay.3182.post-restart-selected-shell", "replay.3191.vertical-toggle-sync-restart",
            "replay.3370.panel-pref-burst-guard"])
        import design_schema
        burst = plan["cases"][-1]
        self.assertEqual(set(burst["targets"]), {"linux-x64", "windows-x64", "macos-arm64"})
        with self.assertRaises(ValueError):
            design_schema.validate_steps(burst["steps"])
        design_schema.validate_steps(burst["steps"], supplemental=True)
        step, = [s for s in burst["steps"] if s["op"] == "panel_burst"]
        self.assertEqual((step["expect"]["writes"], step["expect"]["notifications"]), (4, 2))
        for item in plan["cases"][-3:]:
            self.assertTrue(item["required"])
            self.assertEqual(item["automation"], "generated")
            self.assertIn("restart", [s["op"] for s in item["steps"]])
            self.assertRegex(item["source_head"], "^[0-9a-f]{40}$")
        self.assertEqual({c["key"] for c in plan["device_not_run"]},
                         {c["key"] for c in selected if c["automation"] == "device"})
        with self.assertRaisesRegex(ValueError, "Wrong diagnostic phase"):
            self.invoke("fetch", plan)
        self.fetch.assert_not_called()

    def test_gate_checks_candidate_and_attempt_before_fetch_or_execution(self):
        for phase in ("fetch", "run", "no-display"):
            plan = plan_for()
            plan["candidates"][TARGET]["head"] = "c"*40
            with self.assertRaisesRegex(ValueError, "candidate identity"):
                self.invoke(phase, plan)
            with self.assertRaisesRegex(ValueError, "Stale QA attempt"):
                self.invoke(phase, dict(plan_for(), attempt=1))
        self.fetch.assert_not_called()
        self.execute.assert_not_called()

    def test_fetch_includes_prior_stable_on_same_target(self):
        plan = plan_for("stable")
        build = plan["candidates"][TARGET]
        self.invoke("fetch", plan)
        self.assertEqual(self.fetch.call_args_list, [
            call(build, self.root / "current"),
            call(dict(build["previous"], target=TARGET), self.root / "previous")])
        self.execute.assert_not_called()

    def test_controller_credentials_prevent_browser_execution(self):
        for name in ("GH_TOKEN", "WINDSURF_API_KEY"):
            with patch.dict(os.environ, {name: "synthetic"}), self.assertRaisesRegex(ValueError, "credentials"):
                self.invoke("run", plan_for())
        self.execute.assert_not_called()

    @patch("sys.platform", "linux")
    def test_display_block_requires_no_display_and_preserves_blocked_rows(self):
        plan = plan_for()
        for name in ("DISPLAY", "MOZ_HEADLESS"):
            with patch.dict(os.environ, {name: "1"}), self.assertRaisesRegex(ValueError, "display state"):
                self.invoke("no-display", plan)
        self.execute.assert_not_called()
        rows = [{"status": "blocked"}]
        self.execute.return_value = rows
        with patch.object(product, "verify_package"), patch.object(product, "unpack"), \
                patch.object(product, "record") as record:
            self.invoke("no-display", plan)
        self.execute.assert_called_once()
        record.assert_called_once_with(plan, TARGET, rows, product.OUTPUT)
