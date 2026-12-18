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
          if [[ "$display_status" == "masked" ]]; then
            shift
            "$@" || true
            return 1
          fi
          if [[ "$display_status" != "0" ]]; then return "$display_status"; fi
          shift
          "$@"
        }
        """
        for display, product, code, event in [
            (1, 0, 0, "no-display unset unset"), (0, 0, 0, "run :1 1"),
            (0, 1, 70, "run :1 1"), (3, 0, 3, ""),
            ("masked", 0, 1, "run :1 1"), ("masked", 1, 1, "run :1 1"),
        ]:
            with self.subTest(display=display, product=product):
                proc = subprocess.run(["bash", "-e", "-c", wrapper + script],
                    env=dict(RUNNER_OS="Linux", DISPLAY=":1", MOZ_HEADLESS="1",
                             product_status=str(product), display_status=str(display)),
                    capture_output=True, text=True, timeout=5)
                self.assertEqual((proc.returncode, proc.stdout.strip()), (code, event), proc.stderr)

    def test_body_only_edits_neither_package_nor_cancel_active_builds(self):
        candidate = workflow("pr_qa_candidate")
        condition = candidate["jobs"]["package"]["if"]
        self.assertEqual(condition.count("github.event.action != 'edited'"), 2)
        self.assertIn("github.event.changes.title && !contains(github.event.changes.title.from", condition)
        self.assertIn("github.event.action == 'edited' && github.run_id", candidate["concurrency"]["group"])
        self.assertIn("!github.event.changes.title", candidate["run-name"])

    def test_uncredentialed_trials_recheck_the_shared_plan_on_linux(self):
        jobs = workflow("agentic_qa_product")["jobs"]
        self.assertEqual(jobs["verify-trial"]["needs"], ["trial-plan", "product"])
        for name in ("trial-plan", "verify-trial"):
            self.assertNotIn("environment", jobs[name])
            self.assertIn("inputs.kind != 'gate'", jobs[name]["if"])
            self.assertEqual(jobs[name]["runs-on"], "ubuntu-24.04")
        self.assertIn("inputs.kind == 'gate'", jobs["product"]["if"])
        self.assertIn("needs.trial-plan.outputs.plan_sha", jobs["product"]["env"]["QA_PLAN_SHA"])

    def test_callers_name_only_the_controller_environment_secret(self):
        key = "WINDSURF_API_KEY"
        self.assertEqual(workflow("agentic_qa")["on"]["workflow_call"]["secrets"],
                         {key: {"required": "false"}})
        for source, job in (("agentic_qa_pr", "qa"), ("package_and_publish_release", "agentic-qa")):
            call = workflow(source)["jobs"][job]
            self.assertEqual(call["uses"], "./.github/workflows/agentic_qa.yml")
            self.assertEqual(call["secrets"], {key: "${{ secrets.WINDSURF_API_KEY }}"})
            self.assertNotIn("environment", call)
        self.assertNotIn("secrets", workflow("agentic_qa")["jobs"]["execute"])
        self.assertNotIn("secrets", str(workflow("agentic_qa_product")))

    def test_controller_receives_credentials_only_in_isolated_turns(self):
        jobs = workflow("agentic_qa")["jobs"]
        self.assertEqual(jobs["plan"]["if"].split("((")[0].strip(),
                         "github.repository == 'Floorp-Projects/Floorp' && github.ref == 'refs/heads/main' && github.ref_protected &&")
        self.assertIn("refs/heads/main", jobs["plan"]["if"])
        self.assertEqual(jobs["execute"]["needs"], "plan")
        self.assertNotIn("secrets", jobs["execute"])
        self.assertEqual(jobs["gate"]["needs"], ["plan", "execute", "evidence_ready"])
        for name, command in (("plan", "plan"), ("gate", "observe")):
            job = jobs[name]
            self.assertEqual(job["environment"], "agentic-qa-controller")
            self.assertEqual(job["runs-on"], "ubuntu-24.04")
            turns = [s for s in job["steps"] if "secrets." in str(s)]
            self.assertEqual(len(turns), 1)
            self.assertEqual(set(turns[0]["env"]), {"WINDSURF_API_KEY"})
            self.assertEqual(turns[0]["env"]["WINDSURF_API_KEY"], "${{ secrets.WINDSURF_API_KEY }}")
            self.assertEqual(turns[0]["run"], "python3 -B tools/agentic_qa/controller.py " + command)
            self.assertTrue(turns[0]["run"].endswith("controller.py " + command))
            self.assertEqual(job["steps"][0]["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(jobs["gate"]["steps"][-2]["id"], "final")
        self.assertIn("QA_MAINTAINERS", jobs["gate"]["steps"][-2]["env"])
        self.assertEqual(jobs["gate"]["outputs"]["verdict_id"], "${{ steps.upload.outputs.artifact-id }}")
        self.assertEqual(jobs["gate"]["steps"][-1]["id"], "upload")
        outputs = workflow("agentic_qa")["on"]["workflow_call"]["outputs"]
        self.assertEqual(outputs["verdict_id"]["value"], "${{ jobs.gate.outputs.verdict_id }}")

    def test_manual_window_is_opt_in_and_separate_from_approval(self):
        jobs = workflow("agentic_qa")["jobs"]
        self.assertEqual(jobs["plan"]["outputs"]["collection"],
                         "${{ steps.intake.outputs.mode == 'pr' && steps.intake.outputs.pr != '' && "
                         "vars.AGENTIC_QA_HOLD_PR == steps.intake.outputs.pr && 'wait' || 'direct' }}")
        hold = jobs["evidence_ready"]
        self.assertEqual(hold["needs"], ["plan", "execute"])
        self.assertEqual(hold["if"], "needs.plan.result == 'success' && needs.execute.result == 'success' && "
                         "needs.plan.outputs.mode == 'pr' && needs.plan.outputs.collection == 'wait'")
        self.assertEqual(hold["environment"], "agentic-qa-manual-ready")
        self.assertEqual(hold["permissions"], {})
        self.assertEqual(hold["steps"], [
            {"run": 'echo "Collection requested. All evidence must still pass verification."'}
        ])
        self.assertFalse({"env", "secrets", "outputs", "continue-on-error"} & hold.keys())
        self.assertEqual(workflow("agentic_qa_pr")["jobs"]["independent-review"]["environment"],
                         "agentic-qa-pr-evidence")
        gate = jobs["gate"]
        self.assertEqual(gate["environment"], "agentic-qa-controller")
        self.assertEqual(gate["timeout-minutes"], "22")
        commands = [step["run"].split()[-1] for step in gate["steps"]
                    if "controller.py " in step.get("run", "")]
        self.assertEqual(commands, ["collect", "observe", "final"])

    def test_manual_window_cannot_skip_validation_or_resume_a_failed_job(self):
        # These expressions use only fixed strings and Boolean operators
        # shared by Actions and JS. Exercise the actual checked-in expressions.
        jobs = workflow("agentic_qa")["jobs"]
        route = jobs["plan"]["outputs"]["collection"][3:-3]
        hold = jobs["evidence_ready"]["if"]
        gate = jobs["gate"]["if"]
        script = ("const route = (steps, vars) => " + route + ";\n"
                  "const hold = needs => " + hold + ";\n"
                  "const collect = (needs, cancelled) => " + gate + ";\n")
        harness = r'''
        const assert = require('node:assert/strict');
        for (const [mode, pr, target, expected] of [
          ['stable', '', '', 'direct'], ['stable', '', '3360', 'direct'],
          ['exempt', '3360', '3360', 'direct'], ['pr', '3360', '', 'direct'],
          ['pr', '3360', '3361', 'direct'], ['pr', '3360', '3360', 'wait']
        ]) {
          const collection = route({intake:{outputs:{mode, pr}}}, {AGENTIC_QA_HOLD_PR:target});
          assert.equal(collection, expected);
          assert.equal(hold({plan:{result:'success',outputs:{mode, collection}},
                             execute:{result:'success'}}), expected === 'wait');
        }
        const outcomes = ['success', 'failure', 'cancelled', 'skipped'];
        for (const mode of ['pr','stable','exempt',''])
        for (const collection of ['direct','wait','','unexpected'])
        for (const cancelled of [false,true])
        for (const plan of outcomes)
        for (const execute of outcomes)
        for (const ready of outcomes) {
          const needs = {plan:{result:plan,outputs:{collection,mode}},
                         execute:{result:execute},evidence_ready:{result:ready}};
          assert.equal(hold(needs), mode === 'pr' && collection === 'wait' &&
                                    plan === 'success' && execute === 'success');
          const expected = [
            'stable/direct/false/success/success/skipped',
            'pr/direct/false/success/success/skipped',
            'pr/wait/false/success/success/success'
          ].includes([mode,collection,cancelled,plan,execute,ready].join('/'));
          assert.equal(collect(needs, () => cancelled), expected);
        }
        '''
        subprocess.run(["node", "-e", script + harness], check=True, timeout=15)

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

    def test_status_uses_only_the_merge_binding_from_protected_intake(self):
        qa = workflow("agentic_qa")
        self.assertEqual(qa["jobs"]["plan"]["outputs"]["merge_binding"], "${{ steps.intake.outputs.merge_binding }}")
        self.assertEqual(qa["on"]["workflow_call"]["outputs"]["merge_binding"]["value"],
                         "${{ jobs.plan.outputs.merge_binding }}")
        step = workflow("agentic_qa_pr")["jobs"]["status"]["steps"][0]
        self.assertEqual(step["env"]["MERGE_BINDING"], "${{ needs.qa.outputs.merge_binding }}")
        harness = """
        const assert = require("node:assert/strict");
        const main = "a".repeat(40), head = "b".repeat(40), old = "c".repeat(40), merge = "d".repeat(40);
        const proof = [main, old, merge].join(":");
        async function check(expected, base, binding, revision = merge, verified = "true", result = "success", rollout = "shadow") {
          const source = {event:"pull_request", pull_requests:[{number:9}], head_sha:head,
                          head_repository:{id:1}, path:".github/workflows/pr_qa_candidate.yml", conclusion:result};
          const context = {sha:main, repo:{}, payload:{workflow_run:source}};
          const env = {VERIFIED:verified, MERGE_BINDING:binding, ROLLOUT:rollout};
          const data = {state:"open", head:{sha:head, repo:{id:1}}, base:{ref:"main", sha:base},
                        merge_commit_sha:revision};
          const writes = [], errors = [];
          const rest = {pulls:{get:async () => ({data})}, repos:{createCommitStatus:async x => writes.push(x)}};
          await report(context, {rest}, {setFailed:e => errors.push(e)}, {env});
          assert.deepEqual(writes.map(w => [w.sha, w.state]), [[head, expected]]);
          assert.equal(writes[0].context, rollout === "shadow" ? "Floorp / Agentic QA (shadow)" : "Floorp / Agentic QA");
          assert.equal(errors.length, expected === "success" ? 0 : 1);
        }
        (async () => {
          await check("success", main, "");
          await check("success", main, "", merge, "true", "success", "enforce");
          await check("success", old, proof);
          await check("failure", old, "");
          await check("failure", main, proof);
          await check("failure", old, proof, "e".repeat(40));
          await check("failure", old, proof, null);
          await check("failure", old, proof, merge, "false");
          await check("failure", old, proof, merge, "true", "failure");
        })().catch(error => { console.error(error); process.exitCode = 1; });
        """
        script = "async function report(context, github, core, process) {\n" + step["with"]["script"] + "}"
        subprocess.run(["node", "-e", script + harness], check=True, timeout=15)

    @patch.dict(os.environ, QA_MAINTAINERS="73892113,42,567,10,56")
    @patch("controller.recheck_evidence")
    def test_enforcement_requires_exact_personal_review_even_for_owner_authored_pr(self, recheck):
        plan = plan_for()
        plan["pr_author"] = 73892113
        verdict = dict(plan=controller.digest(plan), verdict="pass", manual=[{"user": 73892113}])
        fingerprint = controller.digest(verdict)
        approval = dict(state="approved", user=dict(id=73892113, type="User"), comment=fingerprint,
                        environments=[dict(name="agentic-qa-pr-evidence")])
        for entries in ([], [approval, approval], [dict(approval, state="rejected")],
                        [dict(approval, user=dict(id=1, type="User"))],
                        [dict(approval, user=dict(id=567, type="User"))],
                        [dict(approval, user=dict(id=10, type="User"))],
                        [dict(approval, user=dict(id=56, type="User"))],
                        [dict(approval, user=dict(id=73892113, type="Bot"))],
                        [dict(approval, comment="b" * 64)], [dict(approval, environments=[])]):
            with self.assertRaises(ValueError):
                controller.confirm_pr(plan, verdict, fingerprint, entries, 10)
        for change in ({"plan": "0" * 64}, {"manual": []}, {"verdict": "fail"}):
            with self.assertRaises(ValueError):
                controller.confirm_pr(plan, dict(verdict, **change), fingerprint, [approval], 10)
        with patch.dict(os.environ, QA_MAINTAINERS="42"), self.assertRaises(ValueError):
            controller.confirm_pr(plan, verdict, fingerprint, [approval], 73892113)
        recheck.assert_not_called()
        controller.confirm_pr(plan, verdict, fingerprint, [approval], 73892113)
        recheck.assert_called_once_with(plan, verdict)
