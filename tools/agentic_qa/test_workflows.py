# SPDX-License-Identifier: MPL-2.0
"""Changes to an Actions trust boundary must be visible in review."""
from pathlib import Path
import os
import subprocess
import sys
import unittest
from unittest.mock import patch
import yaml

import controller
from test_contract import plan_for

ROOT = Path(__file__).resolve().parents[2]


def workflow(name):
    return yaml.load((ROOT / ".github/workflows" / (name + ".yml")).read_bytes(), Loader=yaml.BaseLoader)


class Workflows(unittest.TestCase):
    def test_only_stable_planning_needs_history(self):
        jobs = workflow("agentic_qa")["jobs"]
        checkout = jobs["plan"]["steps"][0]["with"]
        self.assertEqual(checkout["ref"], "${{ github.sha }}")
        self.assertEqual(checkout["fetch-depth"], "${{ inputs.bundle != '' && '0' || '1' }}")
        self.assertEqual(checkout["persist-credentials"], "false")
        self.assertNotIn("fetch-depth", jobs["gate"]["steps"][0]["with"])

    def test_products_cannot_use_controller_environment_or_mutate_status(self):
        product = workflow("agentic_qa_product")
        self.assertEqual(product["permissions"], {"actions": "read", "contents": "read"})
        self.assertEqual(set(product["on"]), {"workflow_call"})
        self.assertNotIn("secrets", str(product))
        job = product["jobs"]["product"]
        self.assertNotIn("environment", job)
        self.assertEqual(job["strategy"]["max-parallel"], "3")
        self.assertEqual(job["timeout-minutes"], "25")
        self.assertEqual(job["steps"][0]["with"]["persist-credentials"], "false")
        run = next(step for step in job["steps"] if "product.py run" in step.get("run", ""))
        self.assertNotIn("GH_TOKEN", str([job["env"], run]))
        self.assertEqual(job["steps"][-1]["if"], "always()")

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux display wrapper")
    def test_only_xvfb_startup_failure_uses_the_display_outage_path(self):
        steps = workflow("agentic_qa_product")["jobs"]["product"]["steps"]
        script = next(s["run"] for s in steps if "xvfb-run" in s.get("run", ""))
        wrapper = """
        python() {
          echo "$3 ${DISPLAY-unset} ${MOZ_HEADLESS-unset}"
          return "$product_status"
        }
        export -f python
        xvfb-run() {
          if [[ "$display_status" != "0" ]]; then return "$display_status"; fi
          shift
          "$@"
        }
        """
        for display, product, code, event in [
            (1, 0, 0, "no-display unset unset"), (0, 0, 0, "run :1 1"),
            (0, 1, 70, "run :1 1"), (3, 0, 3, ""),
        ]:
            with self.subTest(display=display, product=product):
                proc = subprocess.run(["bash", "-e", "-c", wrapper + script],
                    env=dict(RUNNER_OS="Linux", DISPLAY=":1", MOZ_HEADLESS="1",
                             product_status=str(product), display_status=str(display)),
                    capture_output=True, text=True, timeout=5)
                self.assertEqual((proc.returncode, proc.stdout.strip()), (code, event), proc.stderr)

    def test_uncredentialed_trials_recheck_the_shared_plan_on_linux(self):
        jobs = workflow("agentic_qa_product")["jobs"]
        self.assertEqual(jobs["verify-trial"]["needs"], ["trial-plan", "product"])
        for name in ("trial-plan", "verify-trial"):
            self.assertNotIn("environment", jobs[name])
            self.assertIn("inputs.kind != 'gate'", jobs[name]["if"])
            self.assertEqual(jobs[name]["runs-on"], "ubuntu-24.04")
        self.assertIn("inputs.kind == 'gate'", jobs["product"]["if"])
        self.assertIn("needs.trial-plan.outputs.plan_sha", jobs["product"]["env"]["QA_PLAN_SHA"])

    def test_controller_receives_credentials_only_in_isolated_turns(self):
        jobs = workflow("agentic_qa")["jobs"]
        self.assertIn("github.ref_protected", jobs["plan"]["if"])
        self.assertIn("refs/heads/main", jobs["plan"]["if"])
        self.assertEqual(jobs["execute"]["needs"], "plan")
        self.assertNotIn("secrets", jobs["execute"])
        self.assertEqual(jobs["gate"]["needs"], ["plan", "execute"])
        for name, command in (("plan", "plan"), ("gate", "observe")):
            job = jobs[name]
            self.assertEqual(job["environment"], "agentic-qa-controller")
            self.assertEqual(job["runs-on"], "ubuntu-24.04")
            turns = [s for s in job["steps"] if "secrets." in str(s)]
            self.assertEqual(len(turns), 1)
            self.assertEqual(set(turns[0]["env"]), {"WINDSURF_API_KEY"})
            self.assertTrue(turns[0]["run"].endswith("controller.py " + command))
            self.assertEqual(job["steps"][0]["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(jobs["gate"]["steps"][-2]["id"], "final")
        self.assertIn("QA_MAINTAINERS", jobs["gate"]["steps"][-2]["env"])
        self.assertEqual(jobs["gate"]["outputs"]["verdict_id"], "${{ steps.upload.outputs.artifact-id }}")
        self.assertEqual(jobs["gate"]["steps"][-1]["id"], "upload")
        outputs = workflow("agentic_qa")["on"]["workflow_call"]["outputs"]
        self.assertEqual(outputs["verdict_id"]["value"], "${{ jobs.gate.outputs.verdict_id }}")

    def test_status_writer_never_runs_product_or_accepts_shadow_for_enforcement(self):
        trigger = workflow("agentic_qa_pr")
        self.assertEqual(trigger["on"]["workflow_run"]["workflows"], ["PR QA candidate"])
        for name, job in trigger["jobs"].items():
            if name != "status":
                self.assertNotIn("write", job["permissions"].values())
        writer = trigger["jobs"]["status"]
        self.assertEqual(writer["permissions"], {"statuses": "write", "pull-requests": "read"})
        self.assertEqual(len(writer["steps"]), 1)
        self.assertIn("needs.independent-review.result == 'success'", writer["steps"][0]["env"]["VERIFIED"])
        script = writer["steps"][0]["with"]["script"]
        self.assertIn("workflow_run.head_sha", trigger["concurrency"]["group"])
        self.assertIn("pr.head.sha !== source.head_sha", script)
        self.assertIn("const ok = pr.base.sha === context.sha", script)
        self.assertIn("Floorp / Agentic QA (shadow)", script)
        self.assertIn("Floorp / Agentic QA", script)
        download = trigger["jobs"]["independent-review"]["steps"][-2]
        self.assertEqual(download["with"]["artifact-ids"], "${{ needs.qa.outputs.verdict_id }}")

    @patch.dict(os.environ, QA_MAINTAINERS="42,567,10,56")
    @patch("controller.recheck_evidence")
    def test_enforcement_requires_an_independent_exact_evidence_review(self, recheck):
        plan = plan_for()
        verdict = dict(plan=controller.digest(plan), verdict="pass", manual=[{"user": 56}])
        fingerprint = controller.digest(verdict)
        approval = dict(state="approved", user=dict(id=42, type="User"), comment=fingerprint,
                        environments=[dict(name="agentic-qa-pr-evidence")])
        for entries in ([], [approval, approval], [dict(approval, state="rejected")],
                        [dict(approval, user=dict(id=1, type="User"))],
                        [dict(approval, user=dict(id=567, type="User"))],
                        [dict(approval, user=dict(id=10, type="User"))],
                        [dict(approval, user=dict(id=56, type="User"))],
                        [dict(approval, user=dict(id=42, type="Bot"))],
                        [dict(approval, comment="b" * 64)], [dict(approval, environments=[])]):
            with self.assertRaises(ValueError):
                controller.confirm_pr(plan, verdict, fingerprint, entries, 10)
        for change in ({"plan": "0" * 64}, {"manual": []}, {"verdict": "fail"}):
            with self.assertRaises(ValueError):
                controller.confirm_pr(plan, dict(verdict, **change), fingerprint, [approval], 10)
        recheck.assert_not_called()
        controller.confirm_pr(plan, verdict, fingerprint, [approval], 10)
        recheck.assert_called_once_with(plan, verdict)
