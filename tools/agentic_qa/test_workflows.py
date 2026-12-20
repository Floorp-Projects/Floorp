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
    def test_vision_runs_between_verification_and_acp_without_secrets(self):
        jobs = workflow("agentic_qa")["jobs"]
        for name, phase in (("adapt", "screen"), ("pixels", "collect")):
            job = jobs[name]
            self.assertNotIn("secrets.", str(job["env"]))
            steps = job["steps"]
            commands = [step.get("run", "") for step in steps]
            i = commands.index("python3 -B tools/agentic_qa/vision_report.py")
            if name == "pixels":
                self.assertNotIn("environment", job)
                self.assertNotIn("secrets.", str(job))
                self.assertEqual(steps[i]["env"], {"QA_VISION_TARGET": "${{ matrix.target }}"})
                self.assertEqual(set(job["outputs"]), controller.cases.STABLE)
                self.assertIn("toJSON(needs.pixels.outputs)", str(jobs["gate"]))
            else:
                self.assertEqual(set(steps[i]), {"name", "run", "timeout-minutes"})
                self.assertTrue(commands[i + 1].endswith("devin.py install"))
            self.assertTrue(commands[i - 1].endswith("controller.py " + phase))
            self.assertTrue(0 < int(steps[i]["timeout-minutes"]) <= 90)

    def test_only_stable_planning_needs_history(self):
        jobs = workflow("agentic_qa")["jobs"]
        checkout = jobs["plan"]["steps"][0]["with"]
        self.assertEqual(checkout["ref"], "${{ github.sha }}")
        self.assertEqual(checkout["fetch-depth"], "${{ inputs.bundle != '' && '0' || '1' }}")
        self.assertEqual(checkout["persist-credentials"], "false")
        self.assertNotIn("fetch-depth", jobs["gate"]["steps"][0]["with"])

    def test_macos_native_sandbox_and_lab_key_boundaries(self):
        product = workflow("agentic_qa_product")
        self.assertIn("bash tools/agentic_qa/offline-macos.sh", str(product))
        self.assertNotIn("QA_DEVICE_PUBLIC_KEY", str(product))
        for job in ("gate", "verify"):
            self.assertIn("vars.AGENTIC_QA_DEVICE_PUBLIC_KEY", str(workflow("agentic_qa")["jobs"][job]))
        wrapper = (ROOT / "tools/agentic_qa/offline-macos.sh").read_text(encoding="utf8")
        self.assertLess(wrapper.index("github-hosted"), wrapper.index("/usr/bin/dscl"))
        self.assertIn("out quick on ! lo0 proto { tcp udp } from any to any group", wrapper)
        self.assertLess(wrapper.index("Status: Enabled"), wrapper.index("product.py run"))
        self.assertNotIn("sudo -n -u", wrapper)
        guards = ["GroupMembership", "checkmembership", "Status: Enabled",
                  "exec /usr/bin/newgrp", 'id -g)" = 49123 ] || exit 70',
                  'id -u)" != 0 ] || exit 70', "exec /usr/bin/env -i", "product.py run"]
        offsets = [wrapper.index(guard) for guard in guards]
        self.assertEqual(offsets, sorted(offsets))
        self.assertNotIn("sandbox-exec", wrapper)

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
        self.assertIn("bash tools/agentic_qa/offline.sh", script)
        script = script.replace("bash tools/agentic_qa/offline.sh", "python -B tools/agentic_qa/product.py run")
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
                    env=dict(QA_HOST="github-hosted", RUNNER_OS="Linux", DISPLAY=":1", MOZ_HEADLESS="1",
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

    def test_description_edits_produce_a_completed_run_without_checkout(self):
        # An all-skipped workflow cannot serve as a metadata update. Both
        # existing_build and the final status writer require success.
        job = workflow("pr_qa_candidate")["jobs"]["description"]
        self.assertEqual(job["if"].strip(), "github.event.action == 'edited' && "
                         "(github.event.changes.title || github.event.changes.body)")
        self.assertEqual(job["permissions"], {})
        self.assertNotIn("environment", job)
        self.assertNotIn("needs", job)
        self.assertEqual(job["steps"], [{"run": "echo 'Recheck current description on protected main'"}])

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
        self.assertEqual(jobs["execute"]["needs"], ["plan", "adapt"])
        self.assertNotIn("secrets", jobs["execute"])
        self.assertEqual(jobs["gate"]["needs"], ["plan", "adapt", "execute", "pixels"])
        for name, command in (("plan", "plan"), ("adapt", "adapt"), ("gate", "observe")):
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
        self.assertNotIn("QA_MAINTAINERS", jobs["gate"]["steps"][-2]["env"])
        self.assertEqual(jobs["gate"]["outputs"]["verdict_id"], "${{ steps.upload.outputs.artifact-id }}")
        self.assertEqual(jobs["gate"]["steps"][-1]["id"], "upload")
        outputs = workflow("agentic_qa")["on"]["workflow_call"]["outputs"]
        self.assertIn("jobs.verify.outputs.verdict", outputs["verdict"]["value"])
        verify = jobs["verify"]
        self.assertEqual(verify["needs"], ["adapt", "gate"])
        self.assertNotIn("environment", verify)
        self.assertNotIn("secrets.", str(verify))
        self.assertIn("needs.gate.outputs.verdict_id", verify["steps"][-2]["with"]["artifact-ids"])
        self.assertIn("needs.gate.outputs.verdict_sha", verify["steps"][-1]["env"]["QA_VERDICT_SHA"])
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
        self.assertIn("needs.qa.outputs.verdict_id != ''", writer["steps"][0]["env"]["VERIFIED"])
        binding = writer["steps"][0]["env"]["VERIFIED"]
        self.assertIn("needs.qa.outputs.verified_binding ==", binding)
        self.assertIn("needs.qa.outputs.verdict_id, needs.qa.outputs.plan_sha,", binding)
        self.assertIn("github.event.workflow_run.head_sha", binding)
        qa = workflow("agentic_qa")
        self.assertEqual(qa["on"]["workflow_call"]["outputs"]["verified_binding"]["value"],
                         "${{ jobs.verify.outputs.verified_binding }}")
        self.assertEqual(qa["jobs"]["verify"]["outputs"]["verified_binding"],
                         "${{ steps.publish.outputs.verified_binding }}")
        script = writer["steps"][0]["with"]["script"]
        self.assertIn("workflow_run.head_sha", trigger["concurrency"]["group"])
        self.assertIn("pr.head.sha !== source.head_sha", script)
        self.assertIn("const ok = pr.base.sha === context.sha", script)
        self.assertIn("Floorp / Agentic QA (shadow)", script)
        self.assertIn("Floorp / Agentic QA", script)
        self.assertNotIn("independent-review", trigger["jobs"])
        self.assertIn("needs.qa.result == 'success'", writer["steps"][0]["env"]["VERIFIED"])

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
        async function check(expected, base, binding, revision = merge, verified = "true", result = "success", rollout = "shadow", title = "Original") {
          const source = {event:"pull_request", pull_requests:[{number:9}], head_sha:head,
                          head_repository:{id:1}, path:".github/workflows/pr_qa_candidate.yml", conclusion:result};
          const context = {sha:main, repo:{}, payload:{workflow_run:source, action:expected === "pending" ? "requested" : "completed"}};
          const env = {DESCRIPTION_SHA:require("node:crypto").createHash("sha256").update("Original\\n").digest("hex"),
                       VERIFIED:verified, MERGE_BINDING:binding, ROLLOUT:rollout};
          const data = {title,state:"open", head:{sha:head, repo:{id:1}}, base:{ref:"main", sha:base},
                        merge_commit_sha:revision};
          const writes = [], errors = [];
          const rest = {pulls:{get:async () => ({data})}, repos:{createCommitStatus:async x => writes.push(x)}};
          await report(context, {rest}, {setFailed:e => errors.push(e)}, {env});
          assert.deepEqual(writes.map(w => [w.sha, w.state]), [[head, expected]]);
          assert.equal(writes[0].context, rollout === "shadow" ? "Floorp / Agentic QA (shadow)" : "Floorp / Agentic QA");
          assert.equal(errors.length, expected === "failure" ? 1 : 0);
        }
        (async () => {
          await check("pending", main, "");
          await check("failure", main, "", merge, "true", "success", "shadow", "Edited");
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

    def test_no_obsolete_manual_helper_in_current_documentation(self):
        docs = (ROOT / "tools/agentic_qa/README.md").read_text(encoding="utf8")
        for obsolete in ("manual_form.py", "Prepare a manual comment offline", "QA_MAINTAINERS"):
            self.assertNotIn(obsolete, docs)
        self.assertIn("device_delivery.py", docs)
        self.assertIn("AGENTIC_QA_DEVICE_PUBLIC_KEY", docs)

    def test_scope_annotation_cannot_turn_a_failed_intake_into_a_pass(self):
        steps = workflow("agentic_qa")["jobs"]["plan"]["steps"]
        intake, = [s for s in steps if s.get("id") == "intake"]
        self.assertNotIn("continue-on-error", intake)
        notice = steps[steps.index(intake) + 1]
        self.assertEqual(notice["if"], "failure() && steps.intake.outputs.device_review == 'required'")
        self.assertIn("::error", notice["run"])
        self.assertNotIn("env", notice)

    def test_no_human_qa_path(self):
        for name in ("agentic_qa", "agentic_qa_pr", "agentic_qa_product"):
            for forbidden in ("QA_MAINTAINERS", "agentic-qa-pr-evidence", "fingerprint", "controller.py confirm"):
                self.assertNotIn(forbidden, str(workflow(name)))
        self.assertNotIn("secrets", workflow("agentic_qa")["jobs"]["probe"])
