# SPDX-License-Identifier: MPL-2.0
"""Synthetic GitHub and ACP exchanges around the real controller and evidence checks."""

import base64
from contextlib import chdir
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

import controller as ci
from contract import batch, binding, check_plan, digest, read_json, record
from pr_build import ROOT
from test_cases import COMMON, PATHS, TRACKED, sample
from test_contract import HEAD, RUN, ATTEMPT, TARGET, plan_for, screenshot, simulated_case, simulated_outage
import test_pr_build
from test_scope import PROSE
import test_stable


MAIN = "c" * 40
# Keep the simulated review independent of new cases added elsewhere in the repository.
FILES = {
    "_qa/cases.yaml": sample("common", COMMON),
    TRACKED["panel-sidebar.vertical-tabs"]["source"]: sample("panel-sidebar", ["panel-sidebar.vertical-tabs"]),
}


def generated():
    return dict(id="navigate", targets=[TARGET], rationale="Observe two loopback pages", path="test.js",
                line="+mock", steps=[dict(op="navigate_" + page, expect=dict(
                    named=True, tablist=True, page=page, private=False)) for page in ("first", "last")])


def with_feedback(plan):
    action = ci.design_schema.compile_case(generated())
    action["key"] = "explore.follow-up"
    plan["feedback"] = dict(initial=digest(plan), action=action, verification=ci.design_schema.verification(action),
                            sessions=["probe", "adaptive", "audit"],
                            receipts={}, observations=[])
    return plan


class Controller(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(ROOT))
        baseline = ci.cases.discover(FILES, PATHS)
        self.enterContext(patch("cases.local", return_value=baseline))
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(ci, "WORK", self.work))
        self.enterContext(patch.object(ci, "ARTIFACT", self.work / "report"))
        ci.ARTIFACT.mkdir()
        self.enterContext(patch.dict(os.environ, GITHUB_OUTPUT=str(self.work / "outputs")))
        self.ask = self.enterContext(patch("devin.ask"))
        self.enterContext(patch("mira_audit.signed_design", return_value={"cases": [generated()], "impact": {}}))
        self.enterContext(patch("visual.review", side_effect=lambda plan, root, target, rows:
                                ("visual-" + target, [{"label": "bound"}])))
        self.enterContext(patch("verification.verify_reviews", return_value=1))
        self.github = self.enterContext(patch("controller.github_api", side_effect=self.get))
        self.matches = self.enterContext(patch("mira_audit.description_matches", return_value=True))
        self.review = self.enterContext(patch("mira_audit.verify", side_effect=self.verify))
        self.changes = [dict(PROSE, filename="browser-features/chrome/common/panel-sidebar/index.ts")]
        self.comments = []
        self.status = dict(id=111, state="Passed")

        # Reuse the GitHub responses of the respective provenance tests. Keep
        # the fake production Deno command isolated from real local git reads.
        self.pr = test_pr_build.Candidates()
        self.addCleanup(self.pr.doCleanups)
        self.pr.setUp()
        self.pr.pr["changed_files"] = 1
        self.pr.pr["base"]["sha"] = MAIN
        self.enterContext(patch("stable.subprocess", SimpleNamespace(check_output=None)))
        self.release = test_stable.Stable()
        self.addCleanup(self.release.doCleanups)
        self.release.setUp()

    def verify(self, number, base, head, changes, api):
        self.assertEqual((number, head, changes), (9, HEAD, self.changes))
        if not self.status or self.status["state"] != "Passed":
            raise ValueError("Missing dedicated Mira audit")
        return self.status["id"]

    def get(self, endpoint):
        if endpoint == f"git/commits/{HEAD}":
            return dict(sha=HEAD, tree=dict(sha="f" * 40))
        if endpoint == f"git/trees/{HEAD}?recursive=1":
            nodes = [dict(path=p, mode="100644", type="blob") for p in PATHS]
            nodes.extend(dict(path=p, mode="100644", type="blob", size=len(raw.encode()), sha=digest(p))
                         for p, raw in FILES.items())
            return {"tree": nodes, "truncated": False}
        if endpoint.startswith("git/blobs/"):
            sha = endpoint.split("/")[-1]
            raw, = [text.encode() for p, text in FILES.items() if digest(p) == sha]
            return {"sha": sha, "content": base64.b64encode(raw).decode()}
        if endpoint == "pulls/9/files?per_page=100&page=1":
            return self.changes
        if endpoint == "pulls/9/reviews/111":
            return {}
        if endpoint.startswith(f"commits/{HEAD}/comments?per_page=100&page="):
            page = int(endpoint.split("=")[-1])
            return self.comments[(page - 1) * 100:page * 100]
        if endpoint == f"compare/{'b' * 40}...{HEAD}?per_page=1":
            return dict(files=self.changes, status="ahead", base_commit={"sha": "b" * 40})
        return self.pr.get(endpoint)

    def pr_input(self):
        return ci.prepare(RUN, ATTEMPT, MAIN, 42, None)

    def pr_plan(self):
        context = self.pr_input()
        keys = [item["key"] for item in context["context"]["cases"]] + ["generated.navigate"]
        with patch.object(ci, "role", side_effect=AssertionError("model scheduling")):
            plan = with_feedback(ci.instructions(context))
        order = plan["order"]
        self.assertCountEqual(order, keys)
        self.assertIn("generated.navigate", order[:3])
        items = {item["key"]: item for item in [*plan["cases"], plan["exploration"], plan["feedback"]["action"]]}
        for target in plan["candidates"]:
            expected = [key for key in [*order, "explore.interaction"] if target in items[key]["targets"]]
            if target == TARGET:
                expected.append("explore.follow-up")
            self.assertEqual([i["key"] for i in batch(plan, target)], expected)
        check_plan(plan, digest(plan), RUN, ATTEMPT)
        return plan

    def test_exempt_only_with_complete_prose_and_current_provenance(self):
        self.changes = [PROSE]
        self.status = None
        data = self.pr_input()
        self.assertEqual((data["mode"], data["head"]), ("exempt", HEAD))
        self.assertTrue(data["reason"])
        self.review.assert_not_called()
        with patch.dict(self.pr.pr["head"], sha="f" * 40), self.assertRaises(ValueError):
            self.pr_input()
        self.changes = [dict(PROSE, patch="")]
        with self.assertRaisesRegex(ValueError, "dedicated"):
            self.pr_input()
        self.ask.assert_not_called()

    def test_small_comparison_includes_rename_source(self):
        change = dict(filename="new.js", status="renamed")
        with self.assertRaisesRegex(ValueError, "rename origin"):
            ci.brief([change], [])
        change["previous_filename"] = "old.js"
        self.assertEqual(ci.brief([change], [])["diff"][0]["previous_filename"], "old.js")

    def test_no_execution_without_dedicated_audit(self):
        for state in ("pending", "Failed", "Inconclusive"):
            with self.subTest(state=state), patch.dict(self.status, state=state), self.assertRaises(ValueError):
                self.pr_input()
        self.status = None
        with self.assertRaises(ValueError):
            self.pr_input()
        self.ask.assert_not_called()

    def test_daylight_needs_a_signed_scope_header_and_a_complete_isolated_diff(self):
        self.changes = [dict(filename="browser-features/chrome/common/split-view/test/splitViewUtilities.test.ts",
                             status="modified", additions=1, deletions=0, changes=1,
                             patch="@@ -20,0 +21 @@\n+// Cover reversed pane order.")]
        header = ci.mira_audit.header(9, MAIN, HEAD, self.changes, "Passed")
        marker = "DAYLIGHT_SCOPE=UNAFFECTED\n"
        row = dict(id=111, state="COMMENTED", commit_id=HEAD,
                   user=dict(login="floorp-review[bot]", type="Bot", id=369911452))
        def get(endpoint):
            return row if endpoint == "pulls/9/reviews/111" else self.get(endpoint)
        self.github.side_effect = get
        def check_counts(items, previous):
            address = [i for i in items if i["key"] == "pwa.readonly-address"]
            self.assertEqual(len(address), 1)
            self.assertEqual(address[0]["automation"], "browser")
            self.assertIs(address[0]["required"], True)
            self.assertEqual(count(address), 3)
            self.assertEqual(count(items), previous + 3)

        def count(items):
            return sum(len(set(i["targets"]) & {"linux-x64", "windows-x64", "macos-arm64"})
                       for i in items if i["automation"] != "auto")
        with patch("controller.inventory", return_value=list(TRACKED.values())), \
                patch("cases.local", return_value=list(TRACKED.values())), \
                patch("mira_audit.valid_signature", return_value=True) as signature:
            def receipt(text):
                row["body"] = header + text + "checked</pre>" + ci.mira_audit.MARK + "a"*128 + " -->"
            receipt(marker + "<pre>")
            for failure in ("inventory", "receipt"):
                rows = deepcopy(list(TRACKED.values()))
                if failure == "inventory":
                    next(i for i in rows if i["key"] in ci.DAYLIGHT)["source"] = "moved.yaml"
                output, summary = self.work / failure, self.work / (failure + ".md")
                with patch.dict(os.environ, GITHUB_OUTPUT=str(output), GITHUB_STEP_SUMMARY=str(summary)):
                    with self.assertRaisesRegex(ValueError, "manual review"):
                        ci.pr_cases(rows, 9, MAIN, HEAD, self.changes,
                                    111 if failure == "inventory" else 112, report=True)
                self.assertIn("device_review=required", output.read_text())
                self.assertIn("Manual review required", summary.read_text())
            receipt("<pre>" + marker)
            with self.assertRaisesRegex(ValueError, "manual review"):
                self.pr_input()
            for field in ("REVIEW", "AFFECTED:undeclared", "AFFECTED:dependencies,unknown"):
                receipt("DAYLIGHT_SCOPE=" + field + "\n<pre>")
                with self.assertRaisesRegex(ValueError, "manual review"):
                    self.pr_input()
            self.assertIn("device_review=required", (self.work / "outputs").read_text())
            receipt("DAYLIGHT_SCOPE=AFFECTED:shared_updater\n<pre>")
            summary = self.work / "scope.md"
            with patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(summary)):
                payload = self.pr_input()
                partial = payload["context"]
            # Count tracked targets before instructions adds generated.navigate.
            check_counts(partial["cases"], 36)
            expected = [i["key"] for i in partial["cases"]] + ["generated.navigate"]
            sealed = ci.instructions(payload)
            self.ask.assert_not_called()
            self.assertCountEqual([i["key"] for i in sealed["cases"]], expected)
            ci.recheck(sealed)
            ci.write_plan(ci.ARTIFACT / "plan.json", sealed)
            for invalid in ([], sorted(ci.DAYLIGHT), ["daylight.update-route"], ["unknown"]):
                bad = deepcopy(sealed)
                bad["audit"]["daylight_excluded"] = invalid
                with self.assertRaisesRegex(ValueError, "Invalid Daylight exclusion"):
                    check_plan(bad, digest(bad), bad["run"], bad["attempt"])
            self.assertEqual(partial["daylight_excluded"], ["daylight.full-mar-package"])
            self.assertEqual({c["key"] for c in partial["cases"] if c["automation"] == "device"},
                             set(ci.DAYLIGHT) - {"daylight.full-mar-package"})
            delivery = [c for c in partial["cases"] if c["key"] == "daylight.scheduled-delivery"]
            self.assertEqual([c["targets"] for c in delivery], [["linux-x64"]])
            self.assertIs(delivery[0]["required"], True)
            self.assertIn("daylight.scheduled-delivery - required", summary.read_text())
            self.assertIn("daylight.signed-full-update - required", summary.read_text())
            self.assertIn("daylight.full-mar-package - excluded", summary.read_text())
            receipt(marker + "<pre>")
            prepared = self.pr_input()
            items = prepared["context"]["cases"]
            check_counts(items, 24)
            self.assertEqual(prepared["context"]["daylight_excluded"], sorted(ci.DAYLIGHT))
            expected = [i["key"] for i in items] + ["generated.navigate"]
            plan = ci.instructions(prepared)
            self.ask.assert_not_called()
            self.assertCountEqual([i["key"] for i in plan["cases"]], expected)
            ci.recheck(plan)
            # The protected Linux workflow installs pointer dependencies from
            # the complete serialized plan, including during the probe.
            path = ci.ARTIFACT / "plan.json"
            for snapshot in (plan, with_feedback(deepcopy(plan))):
                ci.write_plan(path, snapshot)
                self.assertIn(b'"pwa.readonly-address"', path.read_bytes())
                case, = [item for item in read_json(path)["cases"]
                         if item["key"] == "pwa.readonly-address"]
                self.assertIn("linux-x64", case["targets"])
                self.assertIs(case["required"], True)
            receipt("<pre>")
            with self.assertRaises(ValueError):
                ci.recheck(plan)
            receipt(marker + "<pre>")
            signature.return_value = False
            with self.assertRaises(ValueError):
                self.pr_input()
            signature.return_value = True
            self.changes[0]["filename"] = ".github/workflows/package.yml"
            with self.assertRaises(ValueError):
                self.pr_input()
            header = ci.mira_audit.header(9, MAIN, HEAD, self.changes, "Passed")
            receipt(marker + "<pre>")
            with self.assertRaisesRegex(ValueError, "manual review"):
                self.pr_input()
            receipt("DAYLIGHT_SCOPE=FULL\n<pre>")
            check_counts(self.pr_input()["context"]["cases"], 39)
            with self.assertRaises(ValueError):
                ci.recheck(plan)

    def test_generator_scope_requires_signed_device_analysis_and_current_measurement(self):
        from infra_checks import PROBES
        self.changes = [dict(filename="tools/agentic_qa/design.py", status="modified",
                             additions=1, deletions=1, patch="@@ -1 +1 @@\n-old\n+new")]
        def get(endpoint):
            if endpoint == "pulls/9/reviews/111":
                header = ci.mira_audit.header(9, MAIN, HEAD, self.changes, "Passed")
                return dict(id=111, body=header + "DAYLIGHT_SCOPE=" + marker + "\n<pre>review</pre>")
            return self.get(endpoint)
        self.github.side_effect = get
        signed = dict(cases=[generated()], impact={}, infrastructure=sorted(PROBES))
        with patch("controller.inventory", return_value=list(TRACKED.values())), \
                patch("cases.local", return_value=list(TRACKED.values())), \
                patch("mira_audit.receipt_verdict", return_value="Passed"), \
                patch("mira_audit.signed_design", return_value=signed), \
                patch("infra_evidence.collect", return_value=dict(run=123)) as collect:
            marker = "REVIEW"
            with self.assertRaisesRegex(ValueError, "manual review"):
                self.pr_input()
            collect.assert_not_called()
            marker = "UNAFFECTED"
            plan = self.pr_input()
            self.assertEqual(plan["context"]["daylight_excluded"], sorted(ci.DAYLIGHT))
            collect.assert_called_once()
            for line in ("installer", "from deps import runner", "channel", "device", "runtime"):
                self.changes[0]["patch"] = "@@ -1 +1 @@\n-" + line + "\n+new"
                with self.assertRaisesRegex(ValueError, "manual review"):
                    self.pr_input()
            collect.assert_called_once()

    def test_offline_rechecks_signed_scope_and_measurement(self):
        self.changes = [dict(filename="tools/agentic_qa/design.py", status="modified",
                             additions=1, deletions=1, patch="@@ -1 +1 @@\n-old\n+new")]
        signed = ci.design_schema.offline_plan(self.changes)
        proof = dict(run=123, attempt=1, tree="f" * 40, artifact=42)
        def get(endpoint):
            if endpoint == "pulls/9/reviews/111":
                header = ci.mira_audit.header(9, MAIN, HEAD, self.changes, "Passed")
                return dict(id=111, body=header + "DAYLIGHT_SCOPE=" + marker + "\n<pre>review</pre>")
            return self.get(endpoint)
        self.github.side_effect = get
        with patch("controller.inventory", return_value=list(TRACKED.values())), \
                patch("cases.local", return_value=list(TRACKED.values())), \
                patch("mira_audit.receipt_verdict", return_value="Passed"), \
                patch("mira_audit.signed_design", return_value=signed), \
                patch("infra_evidence.collect", return_value=proof) as collect:
            marker = "UNAFFECTED"
            source = f"contents/tools/agentic_qa/infra_checks.py?ref={HEAD}"
            self.pr.sources[source] = ci.Path(ci.__file__).with_name("infra_checks.py").read_bytes()
            with patch.dict(self.pr.sources, {source: b"changed"}), self.assertRaisesRegex(ValueError, "runner"):
                self.pr_input()
            record = self.pr_input()
            self.assertEqual(record["mode"], "offline-qa")
            def verify():
                return ci.verify_offline(record, RUN, ATTEMPT, MAIN, 42, "7", digest(record))
            self.assertEqual(verify(), f"7:{digest(record)}:{HEAD}")
            collect.assert_called_with(9, MAIN, HEAD, wait=False)
            with patch.dict(self.pr.pr, title="edited"), self.assertRaises(ValueError):
                verify()
            collect.return_value = dict(proof, attempt=2)
            with self.assertRaisesRegex(ValueError, "evidence changed"):
                verify()
            collect.return_value = proof
            for marker in ("REVIEW", "AFFECTED:branding", "FULL"):
                with self.assertRaises(ValueError):
                    verify()
            self.ask.assert_not_called()

    def test_only_initial_intake_can_defer_verified_integration(self):
        from infra_checks import PROBES
        self.changes[0]["filename"] = "tools/agentic_qa/design.py"
        signed = dict(cases=[generated()], impact={}, infrastructure=sorted(PROBES))
        with (patch("mira_audit.signed_design", return_value=signed),
              patch("infra_evidence.inventory", return_value={}),
              patch("infra_evidence.select", return_value=((45, 1, HEAD), "queued")) as select,
              patch("infra_evidence.collect") as collect):
            result = ci.prepare(RUN, 1, MAIN, 42, None, defer=True)
            self.assertEqual(result, dict(schema=1, mode="waiting", waiting_kind="integration", run=RUN, attempt=1,
                                          base=MAIN, head=HEAD, pr=9, waiting=45))
            select.assert_called_once_with({}, 9, MAIN, HEAD, pending=True)
            collect.assert_not_called()
            with patch.dict(os.environ, GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT="1",
                            GITHUB_SHA=MAIN, SOURCE_RUN="42", BUNDLE=""), patch("sys.argv", ["ci", "prepare"]):
                ci.main()
            self.assertEqual(read_json(ci.ARTIFACT / "waiting.json", 1024), result)
            emitted = Path(os.environ["GITHUB_OUTPUT"]).read_text(encoding="utf8").splitlines()
            self.assertIn("waiting=45", emitted)
            self.assertIn("waiting_kind=integration", emitted)
            self.assertIn("pr=9", emitted)
            self.assertFalse((ci.ARTIFACT / "offline.json").exists())
            select.return_value = ((45, 1, HEAD), "completed")
            self.assertIsNone(ci.pending_integration(9, MAIN, HEAD))
            select.side_effect = ValueError("invalid run")
            with self.assertRaisesRegex(ValueError, "invalid run"):
                ci.pending_integration(9, MAIN, HEAD)

    def test_retry_defers_integration_only_after_a_package_stage(self):
        from infra_checks import PROBES
        self.changes[0]["filename"] = "tools/agentic_qa/design.py"
        signed = dict(cases=[generated()], impact={}, infrastructure=sorted(PROBES))
        target = f"https://github.com/{ci.pr_build.REPOSITORY}/actions/runs/{RUN}"

        def status(status_id, kind, waiting):
            return dict(id=status_id, context="Floorp / Agentic QA", state="pending", target_url=target,
                        creator=dict(id=41898282, login="github-actions[bot]"),
                        description=f"Waiting for {kind} {waiting}")

        def prepare_attempt(attempt, statuses, pages=None):
            def get(endpoint):
                if endpoint == f"commits/{HEAD}/statuses?per_page=100":
                    return statuses
                if pages and endpoint in pages:
                    return pages[endpoint]
                return self.get(endpoint)
            self.github.side_effect = get
            with (patch("mira_audit.signed_design", return_value=signed),
                  patch("infra_evidence.inventory", return_value={}),
                  patch("infra_evidence.select", return_value=((45, 1, HEAD), "in_progress")),
                  patch("infra_evidence.collect", return_value=dict(run=123, attempt=1, tree="f" * 40, artifact=42)) as collect):
                return ci.prepare(RUN, attempt, MAIN, 42, None, defer=True), collect

        result, collect = prepare_attempt(2, [status(100, "integration", 45)])
        self.assertNotEqual(result["mode"], "waiting")
        collect.assert_called_once_with(9, MAIN, HEAD, wait=True)

        result, collect = prepare_attempt(3, [status(100, "package", 42), status(101, "integration", 45)])
        self.assertNotEqual(result["mode"], "waiting")
        collect.assert_called_once_with(9, MAIN, HEAD, wait=True)

        result, collect = prepare_attempt(2, [status(100, "package", 42)])
        self.assertEqual(result, dict(schema=1, mode="waiting", waiting_kind="integration", run=RUN, attempt=2,
                                      base=MAIN, head=HEAD, pr=9, waiting=45))
        collect.assert_not_called()

        def filler(status_id):
            return dict(id=status_id, context="unrelated", state="success")

        for position in (100, 101):
            with self.subTest(position=position):
                package = status(200, "package", 42)
                fillers = [filler(999 - index) for index in range(position - 1)]
                rows = fillers + [package] if position == 100 else fillers
                pages = {f"commits/{HEAD}/statuses?per_page=100&page=2": [] if position == 100 else [package]}
                result, collect = prepare_attempt(2, rows, pages)
                self.assertEqual(result["waiting_kind"], "integration")
                collect.assert_not_called()

        forged = status(100, "package", 42)
        forged["creator"] = dict(id=1, login="attacker")
        with self.assertRaisesRegex(ValueError, "Unexpected waiting status issuer"):
            prepare_attempt(2, [forged])

    def test_infrastructure_measurement_is_rechecked(self):
        from infra_checks import PROBES
        self.changes[0]["filename"] = "tools/agentic_qa/design.py"
        signed = dict(cases=[generated()], impact={}, infrastructure=sorted(PROBES))
        proof = dict(run=123, attempt=1, tree="f" * 40, artifact=42)
        with patch("mira_audit.signed_design", return_value=signed), patch(
                "infra_evidence.collect", return_value=proof) as collect:
            plan = ci.instructions(self.pr_input())
            self.assertEqual(plan["audit"]["infrastructure"], proof)
            collect.assert_called_once_with(9, MAIN, HEAD, wait=True)
            ci.recheck(plan)
            collect.return_value = dict(proof, attempt=2)
            with self.assertRaisesRegex(ValueError, "Infrastructure"):
                ci.recheck(plan)

    def test_pr_rechecks_live_head_review_and_package(self):
        plan = self.pr_plan()
        ci.recheck(plan)
        for source, change in (
            (self.pr.pr["head"], {"sha": "d" * 40}), (self.pr.pr["base"], {"sha": "d" * 40}),
            (self.pr.pr["user"], {"id": 999}),
            (self.status, {"id": 112}), (self.status, {"state": "pending"}),
            (self.pr.artifacts[0], {"digest": "sha256:" + "d" * 64}),
        ):
            with self.subTest(change=change), patch.dict(source, change), self.assertRaises(ValueError):
                ci.recheck(plan)

    def test_stale_pr_metadata_cannot_authorize_a_plan_or_exemption(self):
        # The PR and its candidate run can both retain the previous base SHA.
        for branch in ({"name": "main", "commit": {"sha": "d" * 40}},
                       {"name": "other", "commit": {"sha": MAIN}},
                       {"name": "main", "commit": None}, {}, None):
            self.pr.main = branch
            for changes in (self.changes, [PROSE]):
                with self.subTest(branch=branch, changes=changes), patch.object(self, "changes", changes):
                    with self.assertRaisesRegex(ValueError, "main branch"):
                        self.pr_input()
        self.review.assert_not_called()
        self.ask.assert_not_called()

    def test_recheck_rejects_main_advancing_without_a_pr_update(self):
        plan = self.pr_plan()
        ci.recheck(plan)
        self.pr.main["commit"]["sha"] = "d" * 40
        self.assertEqual(self.pr.pr["base"]["sha"], plan["base"])
        with self.assertRaisesRegex(ValueError, "main branch"):
            ci.recheck(plan)

    def test_main_advancing_during_scope_assessment_blocks_even_an_exemption(self):
        for changes in (self.changes, [PROSE]):
            with self.subTest(changes=changes), patch.object(self, "changes", changes), patch(
                    "pr_build.current_main", side_effect=[MAIN, "d" * 40]), self.assertRaisesRegex(ValueError, "main branch"):
                self.pr_input()
        self.ask.assert_not_called()

    def test_verified_main_merge_is_bound_through_exemption_plan_and_recheck(self):
        self.pr.behind_main()
        binding = f"{MAIN}:{'d' * 40}:{test_pr_build.MERGE}"
        with patch.object(self, "changes", [PROSE]):
            exempt = self.pr_input()
            self.assertEqual((exempt["mode"], exempt["base"], exempt["merge_binding"]),
                             ("exempt", MAIN, binding))
        plan = self.pr_plan()
        self.assertEqual((plan["base"], plan["merge_binding"]), (MAIN, binding))
        ci.recheck(plan)
        with patch.dict(plan, merge_binding=""), self.assertRaises(ValueError):
            ci.recheck(plan)
        with patch.dict(self.pr.pr, merge_commit_sha="f" * 40), self.assertRaises(ValueError):
            ci.recheck(plan)
        with patch.dict(self.pr.parents[0], sha="d" * 40), self.assertRaises(ValueError):
            self.pr_input()

    def test_executor_cannot_drop_repeat_or_invent_work(self):
        data = self.pr_input()
        order = [item["key"] for item in data["context"]["cases"]] + ["generated.navigate"]
        for keys, explore in ((order[1:], []), (order * 2, []), (order, ["startup", "windows"]),
                              (order, ["startup", "exec"]), (order, ["startup", "tabs", "tabs"])):
            with patch.object(ci, "pr_schedule", return_value=dict(order=keys, explore=explore)):
                with self.subTest(keys=keys, explore=explore), self.assertRaises(ValueError):
                    ci.instructions(deepcopy(data))

    def test_exploration_cannot_target_an_unaffected_feature(self):
        data = self.pr_input()
        data["context"]["diff"][0]["path"] = "tools/agentic_qa/README.md"
        order = [item["key"] for item in data["context"]["cases"]] + ["generated.navigate"]
        with patch.object(ci, "pr_schedule", return_value=dict(order=order, explore=["startup", "sidebar"])):
            with self.assertRaisesRegex(ValueError, "scope"):
                ci.instructions(deepcopy(data))
        self.assertNotIn("exploration", ci.instructions(data))

    def stable_input(self):
        # Link the two release manifests to the distinct products used in
        # simulated_case. A shared Runtime BuildID alone cannot prove upgrade.
        self.release.previous = deepcopy(self.release.previous)
        for index, manifest in enumerate((self.release.manifest, self.release.previous)):
            for target in manifest["targets"]:
                for native in target["native_verifications"]:
                    native["build_id2"] = f"5670e7fe-d9a4-488c-beb6-814ed899e9f{index}"
        return ci.prepare(42, ATTEMPT, HEAD, 0, self.release.bundle)

    def test_incomplete_stable_patch_must_be_recovered_before_authoring(self):
        self.changes[0]["patch"] = "a"*3100
        with patch("stable_diff.complete_patches") as fill:
            data = self.stable_input()
            fill.assert_called_once()
            with self.assertRaisesRegex(ValueError, "Incomplete Stable patch"):
                ci.instructions(data)
            self.ask.assert_not_called()

    def test_stable_plan_includes_native_address_on_both_linux_runners(self):
        inventory = ci.cases.discover(FILES, PATHS) + [deepcopy(TRACKED["pwa.readonly-address"])]
        with patch("cases.local", return_value=inventory):
            data = self.stable_input()
        order = [item["key"] for item in data["context"]["cases"]]
        self.ask.side_effect = [
            ("author", {"impact": "Verify native PWA dragging", "additions": []}),
            ("reviewer", {"approved": True, "findings": []}),
            ("operator", {"order": order, "explore": [], "probe": ["startup", "tabs"]}),
        ]
        path = ci.ARTIFACT / "plan.json"
        plan = ci.instructions(data)
        self.assertNotIn("pwa.readonly-address", [c["key"] for c in batch(plan, "linux-x64")])
        # The gate consumes the adapted plan, after the separate diagnostic probe.
        ci.write_plan(path, with_feedback(plan))
        self.assertIn(b'"pwa.readonly-address"', path.read_bytes())
        plan = read_json(path)
        self.assertEqual(plan["mode"], "stable")
        for target in ("linux-x64", "linux-arm64"):
            self.assertIn(target, plan["candidates"])
            case, = [c for c in batch(plan, target) if c["key"] == "pwa.readonly-address"]
            self.assertIs(case["required"], True)
            self.assertEqual(case["automation"], "browser")

    def test_stable_additions_are_reviewed_and_rechecked(self):
        data = self.stable_input()
        context = data["context"]
        self.assertTrue(context["specs"] and context["diff"])
        self.assertEqual((context["base"], context["head"]), (data["base"], data["head"]))
        delta = dict(TRACKED["panel-sidebar.vertical-tabs"], key="delta.layout", modes=["stable"])
        delta.pop("source")
        order = [item["key"] for item in context["cases"]] + [delta["key"]]
        self.ask.side_effect = [
            ("author", {"impact": "Check tab layout after an update", "additions": [delta]}),
            ("reviewer", {"approved": True, "findings": []}),
            ("operator", {"order": order, "explore": [], "probe": ["startup", "tabs"]}),
            ("observer", {"findings": []}),
        ]
        plan = ci.instructions(data)
        self.assertEqual([c.args[0].splitlines()[1] for c in self.ask.call_args_list],
                         [f"name: floorp-qa-{role}" for role in ("create", "audit", "run")])
        self.assertIn(delta, self.ask.call_args_list[1].args[1]["cases"])
        self.assertEqual(plan["audit"]["digest"], digest(plan["cases"]))
        with_feedback(plan)
        self.evidence(plan)
        summary = ci.check_results(plan)
        ci.finalize(plan, summary, ci.observe(plan, summary))
        report = read_json(ci.ARTIFACT / "verdict.json")
        self.assertEqual(report["verdict"], "pass")
        self.assertEqual({r["target"] for r in report["results"] if r["key"] == delta["key"]},
                         set(delta["targets"]))
        self.release.release["assets"][0]["digest"] = "sha256:" + "e" * 64
        with self.assertRaisesRegex(ValueError, "Previous Stable changed"):
            ci.recheck(plan)

    def large_stable_input(self):
        self.changes = [dict(filename=f"docs/{i}.md", status="removed") for i in range(300)]
        diff = [dict(path=row["filename"], status=row["status"]) for row in self.changes]
        diff.append(dict(path="browser-features/chrome/common/panel-sidebar/index.ts",
                         status="modified", patch="changed"))
        comparison = dict(base="b" * 40, head=HEAD, paths=len(diff), excerpts=1,
                          digest=ci.stable_diff.comparison_digest("b" * 40, HEAD, diff))
        with patch("stable_diff.complete", return_value=dict(diff=diff, comparison=comparison)) as complete:
            data = self.stable_input()
            complete.assert_called_once_with("b" * 40, HEAD, self.changes)
        return data

    def test_large_release_requires_review_of_the_whole_comparison(self):
        data = self.large_stable_input()
        context = data["context"]
        comparison = context["comparison"]
        self.assertEqual(len(context["diff"]), 301)
        self.ask.side_effect = [
            ("author", {"impact": "Sidebar changes", "additions": []}),
            ("auditor", {"approved": True, "findings": [], "reviewed_diff": comparison["digest"]}),
            ("runner", {"order": [i["key"] for i in context["cases"]], "explore": [], "probe": ["startup", "tabs"]}),
        ]
        plan = ci.instructions(data)
        self.assertEqual(plan["audit"]["comparison"], comparison)
        for call in self.ask.call_args_list[:2]:
            self.assertEqual(len(call.args[1]["diff"]), 301)
        self.assertIn("reviewed_diff", self.ask.call_args_list[1].args[0])
        execution = self.ask.call_args_list[2].args[1]
        self.assertIn("panel-sidebar.vertical-tabs", execution["impacted"])
        self.assertNotIn("diff", execution)
        self.assertEqual(plan["audit"]["reviewed_diff"], comparison["digest"])
        for field in ("reviewed_diff", "comparison"):
            stale = deepcopy(plan)
            del stale["audit"][field]
            with self.assertRaisesRegex(ValueError, "Unverified Stable comparison"):
                check_plan(stale, digest(stale), stale["run"], stale["attempt"])

    def test_capped_page_without_complete_inventory_cannot_reach_acp(self):
        self.changes *= 300
        with patch("stable_diff.complete", side_effect=ValueError("Missing history")):
            with self.assertRaisesRegex(ValueError, "Missing history"):
                self.stable_input()
        data = self.large_stable_input()
        data["context"]["diff"].pop()
        with self.assertRaisesRegex(ValueError, "changed Stable"):
            ci.instructions(data)
        self.ask.assert_not_called()

    def test_missing_or_stale_large_release_review_stops_before_execution(self):
        data = self.large_stable_input()
        for receipt in ({}, {"reviewed_diff": "f" * 64}):
            self.ask.reset_mock()
            self.ask.side_effect = [
                ("author", {"impact": "Sidebar changes", "additions": []}),
                ("auditor", {"approved": True, "findings": [], **receipt}),
            ]
            with self.assertRaisesRegex(ValueError, "full Stable comparison"):
                ci.instructions(deepcopy(data))
            self.assertEqual(self.ask.call_count, 2)

    def test_stable_bad_generation_or_audit_stops_before_execution(self):
        data = self.stable_input()
        self.ask.return_value = "author", {"impact": "test", "additions": [{"key": "common.smoke"}]}
        with self.assertRaises(ValueError):
            ci.instructions(deepcopy(data))
        self.assertEqual(self.ask.call_count, 1)
        for reviewer, approved, findings in (("author", True, []), ("other", False, []),
                                             ("other", True, ["Missing migration coverage"])):
            self.ask.reset_mock()
            self.ask.side_effect = [
                ("author", {"impact": "Check restored tabs", "additions": []}),
                (reviewer, {"approved": approved, "findings": findings}),
            ]
            with self.subTest(reviewer=reviewer, findings=findings), self.assertRaises(ValueError):
                ci.instructions(deepcopy(data))
            self.assertEqual(self.ask.call_count, 2)

    def evidence(self, plan, status="pass", key="common.smoke", failure_target=None):
        # Synthetic product output travels through the real ZIP and evidence validators.
        archives, artifacts = {}, []
        run = plan["run"]
        source = plan["base"] if plan["mode"] == "pr" else plan["head"]
        for number, (target, build) in enumerate(plan["candidates"].items(), 200):
            root = self.work / target
            root.mkdir()
            automated = [item for item in batch(plan, target) if item["automation"] in ("auto", "generated")]
            rows = [simulated_case(root, item, build, i, plan) for i, item in enumerate(automated)]
            if target == failure_target:
                rows[0].update(status="fail", observed={}, evidence=[])
            if target == TARGET and status != "pass":
                row = next(row for row in rows if row["key"] == key)
                item = next(i for i in automated if i["key"] == key)
                if status == "blocked":
                    row.update(simulated_outage(root, item, plan, target, "outage.json"))
                else:
                    row.update(status=status, observed={}, evidence=[])
            record(plan, target, rows, root)
            archive = self.work / f"{target}.zip"
            with zipfile.ZipFile(archive, "w") as package:
                for path in root.iterdir():
                    package.write(path, path.name)
            content = archive.read_bytes()
            archives[f"actions/artifacts/{number}/zip"] = content
            artifacts.append(dict(name=f"qa-results-{run}-{ATTEMPT}-{target}", id=number, expired=False,
                                  workflow_run={"id": run, "head_sha": source}, size_in_bytes=len(content),
                                  digest="sha256:" + hashlib.sha256(content).hexdigest()))
        self.enterContext(patch("transport.github_api", return_value=dict(
            artifacts=artifacts, total_count=len(artifacts))))
        self.enterContext(patch("transport.download", side_effect=lambda endpoint, path, *_:
                                path.write_bytes(archives[endpoint])))
        original = ci.result_artifacts
        self.enterContext(patch("controller.result_artifacts",
                                side_effect=lambda p: original(p) if "feedback" in p else {}))
        return artifacts

    def test_agent_cannot_pass_a_failed_browser_case(self):
        plan = self.pr_plan()
        self.evidence(plan, status="fail")
        with self.assertRaisesRegex(ValueError, "Product failure"):
            ci.check_results(plan)
        self.assertFalse((ci.ARTIFACT / "verdict.json").exists())

    def test_original_artifacts_must_exist_until_approval(self):
        plan = self.pr_plan()
        artifacts = self.evidence(plan)
        summary = ci.check_results(plan)
        ci.recheck_evidence(plan, summary)
        for changed in ({"expired": True}, {"id": 900}, {"digest": "sha256:" + "7" * 64}):
            with patch.dict(artifacts[0], changed), self.assertRaises(ValueError):
                ci.recheck_evidence(plan, summary)
        artifacts.pop()
        with self.assertRaises(ValueError):
            ci.recheck_evidence(plan, summary)

    def test_required_outage_fails_without_wait(self):
        plan = self.pr_plan()
        self.evidence(plan, status="blocked")
        self.github.reset_mock()
        with self.assertRaisesRegex(ValueError, "Required case blocked"):
            ci.check_results(plan)
        self.github.assert_not_called()

    def test_pr_through_verdict_rechecks_after_observation(self):
        plan = self.pr_plan()
        self.evidence(plan)
        summary = ci.check_results(plan)
        self.ask.return_value = "observer", {"findings": ["Inconsistent restored tab"]}
        with self.assertRaisesRegex(ValueError, "investigation"):
            ci.finalize(plan, summary, ci.observe(plan, summary))
        self.ask.return_value = "observer", {"findings": [], "warnings": ["Minor theme difference"]}
        observation = ci.observe(plan, summary)
        self.assertEqual(observation["warnings"], ["Minor theme difference"])
        with self.assertRaisesRegex(ValueError, "Independent observer"):
            ci.finalize(plan, summary, dict(observation, session=plan["executor"]))
        with patch.dict(self.status, id=222), self.assertRaises(ValueError):
            ci.finalize(plan, summary, observation)
        self.assertFalse((ci.ARTIFACT / "verdict.json").exists())
        ci.finalize(plan, summary, observation)
        result = read_json(ci.ARTIFACT / "verdict.json")
        with patch.object(ci, "check_results", return_value=summary) as fresh:
            ci.verify_publication(plan, summary, observation, result, digest(result))
            with self.assertRaisesRegex(ValueError, "bind this analysis"):
                ci.verify_publication(plan, summary, dict(observation, session="other"), result, digest(result))
            with self.assertRaisesRegex(ValueError, "Uploaded verdict"):
                ci.verify_publication(plan, summary, observation, dict(result, plan="stale"), digest(result))
            fresh.return_value = dict(summary, results=[])
            with self.assertRaisesRegex(ValueError, "measurements changed"):
                ci.verify_publication(plan, summary, observation, result, digest(result))
        self.assertEqual(result["verdict"], "pass")
        self.assertIn("verdict=pass", (self.work / "outputs").read_text())
        self.assertEqual(result["plan"], digest(plan))
        self.assertEqual(set(result["receipts"]), set(plan["candidates"]))
        expected = [(target, item["key"]) for target in plan["candidates"]
                    for item in [*plan["cases"], plan["exploration"], plan["feedback"]["action"]] if target in item["targets"]]
        self.assertCountEqual([(row["target"], row["key"]) for row in result["results"]], expected)

    def test_pr_commands_bind_the_review_to_the_uploaded_verdict(self):
        def command(name):
            with patch.object(ci.sys, "argv", ["controller.py", name]):
                ci.main()

        self.enterContext(patch.dict(os.environ, GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT=str(ATTEMPT),
                                     GITHUB_ACTOR_ID="11", SOURCE_RUN="42", BUNDLE="", GITHUB_SHA=MAIN,
                                     GITHUB_STEP_SUMMARY=str(self.work / "summary.md")))
        command("prepare")
        self.assertIn("tree=" + "f" * 40, (self.work / "outputs").read_text())
        cases = read_json(self.work / "input.json")["context"]["cases"]
        self.ask.return_value = "operator", dict(order=[c["key"] for c in cases]+["generated.navigate"], explore=[])
        command("plan")
        plan = read_json(ci.ARTIFACT / "plan.json")
        with_feedback(plan)
        (ci.ARTIFACT / "plan.json").write_bytes(ci.canonical(plan))
        os.environ["QA_PLAN_SHA"] = digest(plan)
        archives = self.evidence(plan)
        command("collect")
        summary = (self.work / "summary.md").read_text()
        self.assertIn("PR observations before final review", summary)
        self.assertIn(digest(plan), summary)
        for build in plan["candidates"].values():
            self.assertIn(f"/runs/{build['run']}/artifacts/{build['artifact']}", summary)
        for archive in archives:
            self.assertIn(f"/runs/{RUN}/artifacts/{archive['id']}", summary)
            self.assertIn(archive["digest"], summary)
        self.ask.return_value = "observer", {"findings": []}
        command("observe")
        command("final")
        path = ci.ARTIFACT / "verdict.json"
        self.assertEqual(read_json(path)["plan"], digest(plan))
        with patch.dict(os.environ, QA_VERDICT_SHA=digest(read_json(path)), QA_VERDICT_ID="987"), patch.object(
                ci, "check_results", return_value=read_json(ci.ARTIFACT / "verified.json", ci.REPORT_LIMIT)):
            command("publish")
            self.assertIn(f"verified_binding=987:{digest(plan)}:{plan['head']}", (self.work / "outputs").read_text())
            os.environ["QA_VERDICT_ID"] = ""
            with self.assertRaisesRegex(ValueError, "artifact identity"):
                command("publish")
        with self.assertRaises(ValueError):
            command("confirm")

    def test_reject_weakened_or_missing_evidence_before_model(self):
        plan = self.pr_plan()
        ci.verification.validate_plan(plan)
        damaged = deepcopy(plan)
        damaged["verification"]["cases"]["panel-sidebar.vertical-tabs"]["visual"] = {}
        with self.assertRaisesRegex(ValueError, "verification contract"):
            ci.verification.validate_plan(damaged)
        damaged = deepcopy(plan)
        damaged["feedback"]["verification"]["assertions"].pop()
        with self.assertRaisesRegex(ValueError, "exploration contract"):
            ci.verification.validate_plan(damaged)
        self.ask.reset_mock()
        for results in ([], [{"status": "blocked"}], [{"status": "fail"}]):
            with self.assertRaisesRegex(ValueError, "Machine checks incomplete"):
                ci.observe(plan, dict(results=results, investigate=[]))
        self.ask.assert_not_called()

    def test_adaptive_probe_never_replaces_the_required_matrix(self):
        plan = self.pr_plan()
        del plan["feedback"]
        measurements = dict(results=[dict(target=TARGET, key=plan["probe"]["key"], status="pass", observed={})],
                            investigate=[], receipts={})
        steps = list(reversed(generated()["steps"]))
        self.ask.side_effect = [("operator-2", dict(trigger="bound", reason="Check reverse navigation", steps=steps)),
                                ("audit-2", dict(approved=True, findings=[]))]
        adapted = ci.adapt(plan, measurements)
        self.assertEqual(adapted["cases"], plan["cases"])
        self.assertEqual(adapted["feedback"]["initial"], digest(plan))
        self.assertEqual(batch(adapted, TARGET)[-1]["steps"], steps)
        self.assertTrue(batch(adapted, TARGET)[-1]["required"])
        self.assertEqual(batch(plan, TARGET), [plan["probe"]])
        # An independently justified repeat is an extra real execution, not a waiver.
        repeat = dict(trigger="bound", reason="Confirm the measured transition on a fresh profile",
                      steps=generated()["steps"])
        self.ask.side_effect = [("operator-2", repeat), ("audit-2", dict(approved=True, findings=[]))]
        repeated = ci.adapt(plan, measurements)
        self.assertEqual(repeated["cases"], plan["cases"])
        self.assertEqual(batch(repeated, TARGET)[-1]["steps"], repeat["steps"])
        self.assertEqual(batch(repeated, TARGET)[-1]["key"], "explore.follow-up")
        altered = deepcopy(repeat["steps"])
        altered[0]["expect"]["page"] = "last"
        for invalid in (altered, [dict(op="exec", expect={})] * 2):
            self.ask.side_effect = [("operator-2", dict(trigger="bound", reason="Change expectations", steps=invalid))]
            with self.assertRaises(ValueError):
                ci.adapt(plan, measurements)

    def test_follow_up_revision_is_bounded_independent_and_bound_to_an_image(self):
        plan = self.pr_plan()
        del plan["feedback"]
        before = digest(plan)
        summary = dict(results=[dict(target=TARGET, key=plan["probe"]["key"], status="pass", observed={})],
                            investigate=[], receipts={})
        steps = list(reversed(generated()["steps"]))
        initial = dict(trigger="bound", reason="Check reverse navigation", steps=steps)
        revised = dict(initial, steps=steps + [steps[0]])
        reject = dict(approved=False, findings=["Return to Last to verify selection."])
        accept = dict(approved=True, findings=[])
        calls = [("designer", initial), ("check", reject), ("revision", revised), ("final", accept)]
        self.ask.reset_mock()
        self.ask.side_effect = calls
        result = ci.adapt(plan, summary)
        self.assertEqual(digest(plan), before)
        self.assertEqual(result["feedback"]["initial"], before)
        self.assertEqual(result["feedback"]["trigger"], "bound")
        self.assertEqual(result["feedback"]["action"]["steps"], revised["steps"])
        self.assertEqual(result["feedback"]["revisions"], [dict(proposal=initial, findings=reject["findings"])])
        self.assertIn("Work as the author", self.ask.call_args_list[0].args[0])
        for call in self.ask.call_args_list:
            self.assertIn("panel_on and panel_off directly write", call.args[0])
            self.assertIn("zero-based step N", call.args[0])
        self.assertNotIn("revision", self.ask.call_args_list[0].args[1])
        self.assertEqual(self.ask.call_args_list[2].args[1]["revision"], result["feedback"]["revisions"][0])
        for invalid in (
            [("designer", dict(initial, trigger="unseen"))],
            [calls[0], ("designer", accept)],
            [calls[0], ("check", dict(approved=False, findings=[]))],
            [calls[0], ("check", dict(reject, approved=True))],
            [*calls[:2], ("revision", dict(initial, reason="Same actions again"))],
            [*calls[:2], ("check", revised)],
            [*calls[:3], ("designer", accept)],
            [*calls[:3], ("final", reject)],
        ):
            self.ask.reset_mock()
            self.ask.side_effect = invalid
            with self.assertRaises(ValueError):
                ci.adapt(plan, summary)
            self.assertEqual(self.ask.call_count, len(invalid))
            self.assertEqual(digest(plan), before)

    def test_metadata_only_prepare_binds_original_package_and_current_design(self):
        build = dict(self.pr.run, workflow_id=123, display_title="QA candidate for PR 9")
        event = dict(build, id=45, display_title="Metadata only", referenced_workflows=[])
        latest = deepcopy(build)

        def get(path):
            if path == "actions/runs/45":
                return event
            if path == "actions/runs/42":
                return latest
            if path == f"actions/workflows/123/runs?head_sha={HEAD}&event=pull_request&per_page=100":
                return dict(workflow_runs=[event, build])
            return self.get(path)

        self.github.side_effect = get
        self.pr.pr.update(title="Edited", body="Exercise restoration after closing a window")
        data = ci.prepare(RUN, ATTEMPT, MAIN, 45, None)
        self.assertEqual((data["source_run"], data["pr"], data["head"]), (42, 9, HEAD))
        self.assertEqual({item["run"] for item in data["candidates"].values()}, {42})
        self.assertEqual(data["context"]["description"], "Edited\nExercise restoration after closing a window")
        self.matches.assert_called_once_with({}, self.pr.pr)
        for field, value in (("head_sha", "e"*40), ("head_repository", {"id": 77}),
                             ("head_branch", "another"), ("workflow_id", 999),
                             ("pull_requests", [dict(self.pr.pr, number=10)]), ("pull_requests", [])):
            latest = deepcopy(build)
            latest[field] = value
            with self.subTest(field=field), patch.object(ci.pr_build, "associated_pr") as associate, \
                    patch.object(ci.pr_build, "resolve_for_base") as resolve:
                with self.assertRaisesRegex(ValueError, "Different metadata association"):
                    ci.prepare(RUN, ATTEMPT, MAIN, 45, None)
                associate.assert_not_called()
                resolve.assert_not_called()
        self.matches.assert_called_once()

    def metadata_fixture(self, package_status="in_progress", package_conclusion=None):
        package = dict(self.pr.run, id=51956711561, workflow_id=123,
                       display_title="QA candidate for PR 9", status=package_status,
                       conclusion=package_conclusion)
        event = dict(package, id=51956933801, display_title="Metadata only",
                     status="completed", conclusion="success", referenced_workflows=[])
        endpoint = f"actions/workflows/123/runs?head_sha={HEAD}&event=pull_request&per_page=100"

        def get(path):
            if path == "actions/runs/51956933801":
                return event
            if path == "actions/runs/51956711561":
                return package
            if path == endpoint:
                return dict(workflow_runs=[event, package])
            return self.get(path)

        return event, package, get

    def test_metadata_only_waits_for_active_same_head_package(self):
        event, package, get = self.metadata_fixture()
        self.github.side_effect = get
        result = ci.prepare(RUN, 1, MAIN, event["id"], None)
        self.assertEqual(result, dict(schema=1, mode="waiting", waiting_kind="package", run=RUN, attempt=1,
                                      base=MAIN, head=HEAD, pr=9, waiting=package["id"]))
        with patch.dict(os.environ, GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT="1",
                        GITHUB_SHA=MAIN, SOURCE_RUN=str(event["id"]), BUNDLE=""), \
                patch("sys.argv", ["ci", "prepare"]):
            ci.main()
        self.assertEqual(read_json(ci.ARTIFACT / "waiting.json", 1024), result)
        emitted = Path(os.environ["GITHUB_OUTPUT"]).read_text(encoding="utf8").splitlines()
        self.assertIn("waiting_kind=package", emitted)
        self.assertIn(f"waiting={package['id']}", emitted)
        self.assertIn("pr=9", emitted)
        self.review.assert_not_called()
        self.ask.assert_not_called()

    def test_pr3445_metadata_edit_waits_for_the_exact_active_three_os_package(self):
        head = "1940d3594c2188c7873643f7fd77aff19a597018"
        branch = "t3/check-daylight-auto-delivery"
        repository = dict(id=437505831, full_name=ci.pr_build.REPOSITORY)
        link = dict(number=3445,
                    head=dict(ref=branch, sha=head, repo=dict(id=repository["id"])),
                    base=dict(ref="main", sha="6bbe0046f654465207e52dabd9950d92a017618c",
                              repo=dict(id=repository["id"])))
        package = dict(self.pr.run, id=51998531526, workflow_id=452411579,
                       display_title="QA candidate for PR 3445", status="in_progress", conclusion=None,
                       repository=repository, head_repository=repository, head_sha=head, head_branch=branch,
                       pull_requests=[link])
        event = dict(package, id=51998854512, display_title="Metadata only",
                     status="completed", conclusion="success", referenced_workflows=[])
        endpoint = f"actions/workflows/452411579/runs?head_sha={head}&event=pull_request&per_page=100"

        def get(path):
            if path == "actions/runs/51998854512":
                return event
            if path == endpoint:
                return dict(workflow_runs=[event, package])
            return self.get(path)

        pr = dict(number=3445, state="open",
                  base=dict(ref="main", sha=link["base"]["sha"],
                            repo=dict(id=repository["id"], full_name=ci.pr_build.REPOSITORY)),
                  head=dict(ref=branch, sha=head, repo=dict(id=repository["id"])))
        pr_get = self.pr.get

        def build_get(path):
            if path == "pulls/3445":
                return pr
            return pr_get(path)

        self.github.side_effect = get
        with patch("pr_build.github_api", side_effect=build_get):
            result = ci.prepare(51998869855, 1, MAIN, event["id"], None)
        self.assertEqual(result, dict(schema=1, mode="waiting", waiting_kind="package", run=51998869855, attempt=1,
                                      base=MAIN, head=head, pr=3445, waiting=51998531526))
        self.review.assert_not_called()
        self.ask.assert_not_called()

    def test_metadata_only_package_wait_uses_the_package_fork_association(self):
        event, package, get = self.metadata_fixture()
        packaging = package["referenced_workflows"][0]
        packaging["ref"] = "refs/pull/9/merge"
        package["pull_requests"] = []
        self.github.side_effect = get
        result = ci.prepare(RUN, 1, MAIN, event["id"], None)
        self.assertEqual(result, dict(schema=1, mode="waiting", waiting_kind="package", run=RUN, attempt=1,
                                      base=MAIN, head=HEAD, pr=9, waiting=package["id"]))

    def test_same_package_association_requires_verifiable_fork_reference(self):
        event, package, get = self.metadata_fixture()
        packaging = package["referenced_workflows"][0]
        packaging["ref"] = "refs/pull/9/merge"
        package["pull_requests"] = []
        event["referenced_workflows"] = [dict(packaging)]
        event["pull_requests"] = []
        self.assertTrue(ci.same_package_association(event, package))
        merge = "e" * 40
        changed_merge = dict(sha=merge, path=packaging["path"].rsplit("@", 1)[0] + "@" + merge)
        for edit in (dict(ref="refs/pull/10/merge"), changed_merge):
            bad = dict(package, referenced_workflows=[dict(packaging, **edit)])
            self.assertFalse(ci.same_package_association(event, bad))
        for refs in ([], [dict(packaging, ref=None)], [dict(packaging, sha=None)]):
            self.assertFalse(ci.same_package_association(event, dict(package, referenced_workflows=refs)))

        event["referenced_workflows"] = []
        self.assertFalse(ci.same_package_association(event, package))
        self.github.side_effect = get
        with self.assertRaisesRegex(ValueError, "Different metadata association"):
            ci.prepare(RUN, 1, MAIN, event["id"], None)

    def test_metadata_only_package_wait_is_not_repeated_on_a_retry(self):
        event, package, get = self.metadata_fixture()
        self.github.side_effect = get
        with self.assertRaisesRegex(ValueError, "Package wait cannot be recovered again"):
            ci.prepare(RUN, 2, MAIN, event["id"], None)

    def test_metadata_only_never_reuses_older_green_or_waits_for_bad_package_state(self):
        event, package, get = self.metadata_fixture()
        older_green = dict(package, id=51952778558, status="completed", conclusion="success")
        endpoint = f"actions/workflows/123/runs?head_sha={HEAD}&event=pull_request&per_page=100"

        def mixed(rows):
            def lookup(path):
                if path == endpoint:
                    return dict(workflow_runs=rows)
                return get(path)
            return lookup

        for status in ("in_progress", "queued", "waiting"):
            active = dict(package, status=status, conclusion=None)
            with self.subTest(status=status):
                self.github.side_effect = mixed([event, active, older_green])
                result = ci.prepare(RUN, 1, MAIN, event["id"], None)
                self.assertEqual((result["mode"], result["waiting"]), ("waiting", active["id"]))

        for rows in (
            [event, dict(package, status="completed", conclusion="failure"), older_green],
            [event, dict(package, id=51956933802, status="in_progress", conclusion=None), older_green],
            [event, dict(package, status="completed", conclusion="cancelled"), older_green],
            [event, dict(package, status="stale", conclusion=None), older_green],
        ):
            with self.subTest(status=rows[1]["status"], conclusion=rows[1]["conclusion"]):
                self.github.side_effect = mixed(rows)
                with self.assertRaisesRegex(ValueError, "Latest package"):
                    ci.prepare(RUN, 1, MAIN, event["id"], None)

        self.github.side_effect = get
        with patch.dict(self.pr.pr["head"], sha="d" * 40), \
                self.assertRaisesRegex(ValueError, "Candidate run differs"):
            ci.prepare(RUN, 1, MAIN, event["id"], None)

    def test_description_update_never_selects_an_older_green_package(self):
        build = dict(id=42, path=ci.pr_build.WORKFLOW, head_sha=HEAD, head_repository=dict(id=1),
                     head_branch="topic", repository=dict(full_name=ci.pr_build.REPOSITORY),
                     workflow_id=123, status="completed", conclusion="success", event="pull_request",
                     display_title="QA candidate for PR 9")
        edit = dict(build, id=45, display_title="Metadata only")
        rows = [edit, dict(edit, id=44, display_title="Unrelated edit"), build]
        self.github.side_effect = lambda _: dict(workflow_runs=rows)
        self.assertEqual(ci.latest_package(edit)["id"], 42)
        rows.append(dict(build, id=43, conclusion="failure"))
        latest = ci.latest_package(edit)
        self.assertEqual((latest["id"], latest["conclusion"]), (43, "failure"))

    def test_description_update_requires_fresh_design(self):
        self.matches.side_effect = [False, True]
        with patch("controller.time.sleep") as sleep, patch("controller.require_current_main"), \
                patch("controller.github_api", return_value=self.pr.pr):
            self.review.side_effect = [8, 9]
            self.assertEqual(ci.await_design(9, MAIN, HEAD, [], self.pr.pr), 9)
            sleep.assert_called_once()

    def test_audit_delivery_wait_only_for_an_absent_signature(self):
        with patch("controller.time.sleep") as sleep, patch("controller.require_current_main"), \
                patch("controller.github_api", return_value=self.pr.pr):
            self.review.side_effect = [ci.mira_audit.PendingAudit(), 8]
            self.assertEqual(ci.await_design(9, MAIN, HEAD, [], self.pr.pr), 8)
            sleep.assert_called_once()
            self.review.side_effect = ValueError("Signed failure")
            with self.assertRaisesRegex(ValueError, "Signed failure"):
                ci.await_design(9, MAIN, HEAD, [], self.pr.pr)
            sleep.assert_called_once()

    def test_generated_trace_binding_rejects_unobserved_step(self):
        plan = self.pr_plan()
        item = next(i for i in plan["cases"] if i["automation"] == "generated")
        build = plan["candidates"][TARGET]
        row = simulated_case(self.work, item, build, 1, plan)
        record(plan, TARGET, [row], self.work)
        from contract import check_proof, proof_file, canonical
        identity = binding(plan, TARGET, item)
        check_proof(row, item, self.work, set(), {}, identity)
        log = read_json(self.work / "1.json")
        row["observed"]["trace"][0]["actual"]["page"] = "other"
        log["observed"] = row["observed"]
        (self.work / "1.json").write_bytes(canonical(log))
        row["evidence"]["1.json"] = proof_file(self.work, "1.json")
        with self.assertRaisesRegex(ValueError, "Generated trace"):
            check_proof(row, item, self.work, set(), {}, identity)
