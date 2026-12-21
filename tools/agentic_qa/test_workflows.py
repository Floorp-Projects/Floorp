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
        for name, phase in (("adapt", "screen"), ("pixels", "collect"), ("extra_pixels", "collect")):
            job = jobs[name]
            self.assertNotIn("secrets.", str(job["env"]))
            steps = job["steps"]
            commands = [step.get("run", "") for step in steps]
            i = commands.index("python3 -B tools/agentic_qa/vision_report.py")
            if name in {"pixels", "extra_pixels"}:
                self.assertNotIn("environment", job)
                self.assertNotIn("secrets.", str(job))
                self.assertEqual(steps[i]["env"], {"QA_VISION_TARGET": "${{ matrix.target }}"})
                self.assertEqual(set(job["outputs"]), controller.cases.STABLE)
                consumer = "gate" if name == "pixels" else "reassess"
                self.assertIn(f"toJSON(needs.{name}.outputs)", str(jobs[consumer]))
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
        for name, command in (("plan", "plan"), ("adapt", "adapt"), ("gate", "observe"),
                              ("reassess", "reassess")):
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
        self.assertEqual(jobs["gate"]["steps"][-4]["id"], "final")
        self.assertEqual(set(jobs["gate"]["steps"][-4]["env"]), {"GH_TOKEN"})
        self.assertEqual(jobs["gate"]["outputs"]["verdict_id"], "${{ steps.upload.outputs.artifact-id }}")
        self.assertEqual(jobs["gate"]["steps"][-1]["id"], "upload")
        outputs = workflow("agentic_qa")["on"]["workflow_call"]["outputs"]
        self.assertIn("jobs.verify.outputs.verdict", outputs["verdict"]["value"])
        verify = jobs["verify"]
        self.assertEqual(verify["needs"], ["adapt", "gate", "authorize", "supplement", "extra_pixels", "reassess"])
        self.assertNotIn("environment", verify)
        self.assertNotIn("secrets.", str(verify))
        self.assertIn("needs.gate.outputs.verdict_id", verify["steps"][-2]["with"]["artifact-ids"])
        self.assertIn("needs.gate.outputs.verdict_sha", verify["steps"][-1]["env"]["QA_VERDICT_SHA"])
        self.assertEqual(outputs["verdict_id"]["value"], "${{ jobs.verify.outputs.verdict_id }}")

    def test_only_signed_pr_supplement_reaches_extra_product_batch(self):
        jobs = workflow("agentic_qa")["jobs"]
        gate = jobs["gate"]
        steps = {step["id"]: step for step in gate["steps"] if "id" in step}
        self.assertEqual(steps["observe"]["run"], "python3 -B tools/agentic_qa/controller.py observe")
        self.assertEqual(steps["final"]["run"], "python3 -B tools/agentic_qa/controller.py final")
        self.assertLess(gate["steps"].index(steps["observe"]), gate["steps"].index(steps["final"]))
        self.assertLess(gate["steps"].index(steps["final"]), gate["steps"].index(steps["request"]))
        self.assertEqual(gate["outputs"]["supplement"], "${{ steps.observe.outputs.supplement }}")
        self.assertEqual(steps["request"]["if"], "steps.observe.outputs.supplement == 'true'")
        self.assertEqual(steps["request"]["with"]["path"], "_dist/agentic-qa/report/request.json")
        for name, prefix in (("request", "qa-gap-request"), ("initial", "qa-initial"), ("upload", "qa-verdict")):
            self.assertEqual(steps[name]["with"]["name"], prefix + "-${{ github.run_id }}-${{ github.run_attempt }}")
        self.assertIn("supplement == 'true'", steps["initial"]["if"])
        self.assertIn("supplement != 'true'", steps["upload"]["if"])
        auth = jobs["authorize"]
        self.assertEqual(auth["needs"], ["plan", "adapt", "gate"])
        self.assertEqual(auth["if"], "needs.plan.outputs.mode == 'pr' && needs.gate.outputs.supplement == 'true'")
        self.assertNotIn("environment", auth)
        self.assertNotIn("secrets.", str(auth))
        self.assertEqual(auth["steps"][-3]["with"]["artifact-ids"], "${{ needs.gate.outputs.initial_id }}")
        self.assertTrue(auth["steps"][-2]["run"].endswith("controller.py authorize"))
        self.assertEqual(auth["steps"][-1]["with"]["path"], "_dist/agentic-qa/approved/plan.json")
        extra = jobs["supplement"]
        self.assertEqual(extra["needs"], "authorize")
        self.assertEqual(extra["permissions"], {"contents": "read", "actions": "read"})
        self.assertNotIn("secrets", extra)
        self.assertNotIn("secrets.", str(extra))
        self.assertNotIn("environment", extra)
        self.assertEqual(extra["env"]["QA_KIND"], "supplement")
        self.assertEqual(extra["env"]["QA_PLAN_SHA"], "${{ needs.authorize.outputs.plan_sha }}")
        self.assertEqual(extra["strategy"]["matrix"]["include"], "${{ fromJSON(needs.authorize.outputs.matrix) }}")
        self.assertEqual(extra["steps"][4]["with"]["artifact-ids"], "${{ needs.authorize.outputs.plan_id }}")
        product = workflow("agentic_qa_product")["jobs"]["product"]
        for step in product["steps"]:
            if step.get("name") in ("Fetch and verify pinned bytes", "Exercise isolated Floorp profiles"):
                self.assertIn(step, extra["steps"])
        self.assertTrue(extra["steps"][-1]["with"]["name"].startswith("qa-supplement-"))

    def test_reassessment_is_bound_to_both_batches_and_cannot_fall_back(self):
        jobs = workflow("agentic_qa")["jobs"]
        job = jobs["reassess"]
        self.assertEqual(job["needs"], ["adapt", "gate", "authorize", "supplement", "extra_pixels"])
        parent = "${{ needs.adapt.outputs.plan_sha }}"
        self.assertEqual(job["env"]["QA_PARENT_SHA"], parent)
        self.assertEqual(job["env"]["QA_PLAN_SHA"], "${{ needs.authorize.outputs.plan_sha }}")
        inputs = {s["with"]["path"]: s["with"]["artifact-ids"] for s in job["steps"]
                  if "artifact-ids" in s.get("with", {})}
        self.assertEqual(inputs, {"_dist/agentic-qa/report": "${{ needs.authorize.outputs.plan_id }}",
                                  "_dist/agentic-qa/original": "${{ needs.gate.outputs.initial_id }}"})
        close = job["steps"][-2]
        self.assertTrue(close["run"].endswith("controller.py close"))
        self.assertEqual(close["env"], {"QA_PLAN_SHA": parent, "GH_TOKEN": "${{ github.token }}"})
        self.assertEqual(job["outputs"]["verdict_sha"], "${{ steps.close.outputs.verdict_sha }}")
        verify = jobs["verify"]
        condition = " ".join(verify["if"].split())
        self.assertIn("!cancelled() && needs.adapt.result == 'success' && needs.gate.result == 'success'", condition)
        normal, extra = condition.split(" || ")
        self.assertIn("needs.gate.outputs.supplement == ''", normal)
        self.assertIn("needs.gate.outputs.supplement == 'true'", extra)
        for phase in ("authorize", "supplement", "extra_pixels", "reassess"):
            self.assertIn(f"needs.{phase}.result == 'skipped'", normal)
            self.assertIn(f"needs.{phase}.result == 'success'", extra)
        publish = verify["steps"][-1]["env"]
        self.assertEqual(publish["QA_PLAN_SHA"], parent)
        self.assertEqual(verify["steps"][-2]["with"]["artifact-ids"], publish["QA_VERDICT_ID"])
        for field in ("verdict_id", "verdict_sha"):
            self.assertIn(f"needs.gate.outputs.{field} != ''", normal)
            self.assertIn(f"needs.reassess.outputs.{field} != ''", extra)
            self.assertIn(f"needs.reassess.outputs.{field} || needs.gate.outputs.{field}", publish["QA_" + field.upper()])

    def test_status_writer_never_runs_product_or_accepts_shadow_for_enforcement(self):
        trigger = workflow("agentic_qa_pr")
        self.assertEqual(trigger["on"]["workflow_run"]["workflows"], ["PR QA candidate"])
        for name, job in trigger["jobs"].items():
            if name != "status":
                self.assertNotIn("write", job["permissions"].values())
        writer = trigger["jobs"]["status"]
        self.assertEqual(writer["permissions"], {"statuses": "write", "pull-requests": "read"})
        post, upload = writer["steps"]
        self.assertEqual(post["id"], "post")
        self.assertEqual(upload, {
            "if": "success() && steps.post.outputs.receipt == 'ready'",
            "uses": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
            "with": {"name": "qa-status-${{ github.run_id }}-${{ github.run_attempt }}", "path": "${{ runner.temp }}/receipt.json", "retention-days": "7", "if-no-files-found": "error"},
        })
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

    def test_queue_tree_corresponds_to_the_packaged_pr_head(self):
        candidate, = (job for job in workflow("pr_qa_candidate")["jobs"].values()
                      if job.get("uses") == "./.github/workflows/package.yml")
        self.assertEqual(candidate["with"]["pr_qa"], "true")
        self.assertEqual(candidate["with"]["skip_signing"], "true")
        steps = workflow("package")["jobs"]["main"]["steps"]
        provenance, = (s for s in steps if s.get("id") == "provenance")
        self.assertEqual(provenance["env"]["PR_QA"], "${{ inputs.pr_qa }}")
        script = provenance["with"]["script"]
        self.assertIn('const prQA = process.env.PR_QA === "true";', script)
        self.assertRegex(script, r'if \(prQA\) \{\s+floorpRef = context.payload.pull_request.head.sha;'
                                r'\s+validateSha\("PR head", floorpRef\);')
        ref = script.index("floorpRef = context.payload.pull_request.head.sha;")
        output = script.index('core.setOutput("floorp_ref", floorpRef);', ref)
        self.assertNotIn("floorpRef =", script[ref + len("floorpRef ="):output])
        checkout, = (s for s in steps if s.get("uses", "").startswith("actions/checkout@")
                     and s.get("with", {}).get("path") == "noraneko")
        self.assertEqual(checkout["with"]["ref"], "${{ steps.provenance.outputs.floorp_ref }}")

    def test_status_uses_only_the_merge_binding_from_protected_intake(self):
        qa = workflow("agentic_qa")
        self.assertEqual(qa["jobs"]["plan"]["outputs"]["merge_binding"], "${{ steps.intake.outputs.merge_binding }}")
        self.assertEqual(qa["on"]["workflow_call"]["outputs"]["merge_binding"]["value"],
                         "${{ jobs.plan.outputs.merge_binding }}")
        step = workflow("agentic_qa_pr")["jobs"]["status"]["steps"][0]
        self.assertEqual(step["env"]["MERGE_BINDING"], "${{ needs.qa.outputs.merge_binding }}")
        self.assertEqual(qa["jobs"]["plan"]["outputs"]["tree"], "${{ steps.intake.outputs.tree }}")
        self.assertEqual(qa["on"]["workflow_call"]["outputs"]["tree"]["value"], "${{ jobs.plan.outputs.tree }}")
        for name in ("tree", "verdict", "plan_sha", "verdict_id"):
            self.assertEqual(step["env"][name.upper()], "${{ needs.qa.outputs." + name + " }}")
        harness = """
        const assert = require("node:assert/strict");
        const fs = require("node:fs"), path = require("node:path");
        const hash = value => require("node:crypto").createHash("sha256").update(value).digest("hex");
        const main = "a".repeat(40), head = "b".repeat(40), old = "c".repeat(40), merge = "d".repeat(40);
        const proof = [main, old, merge].join(":");
        async function check(expected, base, binding, revision = merge, verified = "true", result = "success",
                             rollout = "shadow", title = "Original", overrides = {}, statusId = 927) {
          const source = {event:"pull_request", pull_requests:[{number:9}], head_sha:head,
                          head_repository:{id:1}, path:".github/workflows/pr_qa_candidate.yml", conclusion:result};
          const context = {sha:main, runId:512, repo:{}, payload:{workflow_run:source, action:expected === "pending" ? "requested" : "completed"}};
          const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "qa-receipt-"));
          const receipt = path.join(dir, "receipt.json");
          const env = {DESCRIPTION_SHA:hash("Original\\n本文"), VERDICT:"pass", PLAN_SHA:"e".repeat(64),
                       VERDICT_ID:"712", TREE:"f".repeat(40), RUNNER_TEMP:dir, GITHUB_RUN_ATTEMPT:"2",
                       VERIFIED:verified, MERGE_BINDING:binding, ROLLOUT:rollout, ...overrides};
          const data = {title,body:"本文", state:"open", head:{sha:head, repo:{id:1}}, base:{ref:"main", sha:base},
                        merge_commit_sha:revision};
          const writes = [], errors = [], outputs = [];
          const rest = {pulls:{get:async () => ({data})}, repos:{createCommitStatus:async x => {
            assert.equal(fs.existsSync(receipt), false);
            writes.push(x);
            return {data:{id:statusId}};
          }}};
          try {
            await report(context, {rest}, {setFailed:e => errors.push(e), setOutput:(k,v) => outputs.push([k,v])}, {env});
            if (expected === "success" && statusId) {
              assert.deepEqual(outputs, [["receipt", "ready"]]);
              const exempt = env.VERDICT === "exempt";
              assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")), {
                schema:1, run:512, attempt:2, status_id:927, mode:rollout, pr:9, base:main, head,
                description_sha:hash(title+"\\n本文"), tree:env.TREE, verdict:env.VERDICT,
                plan_sha:exempt ? "" : env.PLAN_SHA, verdict_id:exempt ? 0 : 712
              });
            } else {
              assert.deepEqual(outputs, []);
              assert.equal(fs.existsSync(receipt), false);
            }
          } finally {
            fs.rmSync(dir, {recursive:true, force:true});
          }
          assert.deepEqual(writes.map(w => [w.sha, w.state]), [[head, expected]]);
          assert.equal(writes[0].context, rollout === "shadow" ? "Floorp / Agentic QA (shadow)" : "Floorp / Agentic QA");
          assert.equal(errors.length, expected === "failure" || !statusId ? 1 : 0);
        }
        (async () => {
          await check("pending", main, "");
          await check("failure", main, "", merge, "true", "success", "shadow", "Edited");
          await check("success", main, "");
          await check("success", main, "", merge, "true", "success", "enforce");
          await check("success", main, "", merge, "true", "success", "shadow", "Original", {}, null);
          await check("success", main, "", merge, "true", "success", "shadow", "Updated prose",
                      {VERDICT:"exempt", PLAN_SHA:"", VERDICT_ID:""});
          for (const invalid of [{TREE:""}, {VERDICT_ID:"0"}, {PLAN_SHA:""}, {VERDICT:"unknown"}]) {
            await check("failure", main, "", merge, "true", "success", "shadow", "Original", invalid);
          }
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

    def test_no_human_qa_path(self):
        for name in ("agentic_qa", "agentic_qa_pr", "agentic_qa_product"):
            for forbidden in ("QA_MAINTAINERS", "agentic-qa-pr-evidence", "fingerprint", "controller.py confirm"):
                self.assertNotIn(forbidden, str(workflow(name)))
        self.assertNotIn("secrets", workflow("agentic_qa")["jobs"]["probe"])
