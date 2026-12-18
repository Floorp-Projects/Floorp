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
from test_contract import HEAD, RUN, ATTEMPT, TARGET, manual_identity, plan_for, screenshot, simulated_case, simulated_outage
import test_pr_build
from test_scope import PROSE
import test_stable


MAIN = "c" * 40
# Keep the simulated review independent of new cases added elsewhere in the repository.
FILES = {
    "_qa/cases.yaml": sample("common", COMMON),
    TRACKED["panel-sidebar.vertical-tabs"]["source"]: sample("panel-sidebar", ["panel-sidebar.vertical-tabs"]),
}


class Controller(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(ROOT))
        baseline = ci.cases.discover(FILES, PATHS)
        self.enterContext(patch("cases.local", return_value=baseline))
        self.work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(ci, "WORK", self.work))
        self.enterContext(patch.object(ci, "ARTIFACT", self.work / "report"))
        ci.ARTIFACT.mkdir()
        self.enterContext(patch.dict(os.environ, QA_MAINTAINERS="73892113,42", GITHUB_OUTPUT=str(self.work / "outputs")))
        self.ask = self.enterContext(patch("devin.ask"))
        self.sleep = self.enterContext(patch("controller.time.sleep"))
        self.github = self.enterContext(patch("controller.github_api", side_effect=self.get))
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
        order = [item["key"] for item in reversed(context["context"]["cases"])]
        self.ask.return_value = "operator", dict(order=order, explore=["startup", "tabs"])
        plan = ci.instructions(context)
        self.assertIn("floorp-qa-run", self.ask.call_args.args[0])
        self.assertEqual(plan["order"], order)
        items = {item["key"]: item for item in [*plan["cases"], plan["exploration"]]}
        for target in plan["candidates"]:
            expected = [key for key in [*order, "explore.interaction"] if target in items[key]["targets"]]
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
        def count(items):
            return sum(len(set(i["targets"]) & {"linux-x64", "windows-x64", "macos-arm64"})
                       for i in items if i["automation"] == "manual")
        def check_manual(items, previous):
            address = [i for i in items if i["key"] == "pwa.readonly-address"]
            self.assertEqual(len(address), 1)
            self.assertTrue(address[0]["required"])
            self.assertEqual(count(address), 3)
            self.assertEqual(count(items), previous + 3)
        with patch("controller.inventory", return_value=list(TRACKED.values())), \
                patch("cases.local", return_value=list(TRACKED.values())), \
                patch("mira_audit.valid_signature", return_value=True) as signature:
            def receipt(text):
                row["body"] = header + text + "checked</pre>" + ci.mira_audit.MARK + "a"*128 + " -->"
            receipt("<pre>" + marker)
            check_manual(self.pr_input()["context"]["cases"], 38)
            receipt(marker + "<pre>")
            prepared = self.pr_input()
            items = prepared["context"]["cases"]
            check_manual(items, 24)
            self.assertEqual(prepared["context"]["daylight_excluded"], sorted(ci.DAYLIGHT))
            self.ask.return_value = "operator", dict(order=[i["key"] for i in items], explore=[])
            plan = ci.instructions(prepared)
            ci.recheck(plan)
            receipt("<pre>")
            with self.assertRaises(ValueError):
                ci.recheck(plan)
            receipt(marker + "<pre>")
            signature.return_value = False
            with self.assertRaises(ValueError):
                self.pr_input()
            signature.return_value = True
            self.changes[0]["filename"] = ".github/workflows/package.yml"
            check_manual(self.pr_input()["context"]["cases"], 38)
            with self.assertRaises(ValueError):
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
        order = [item["key"] for item in data["context"]["cases"]]
        for keys, explore in ((order[1:], []), (order * 2, []), (order, ["startup", "windows"]),
                              (order, ["startup", "exec"]), (order, ["startup", "tabs", "tabs"])):
            self.ask.return_value = "operator", dict(order=keys, explore=explore)
            with self.subTest(keys=keys, explore=explore), self.assertRaises(ValueError):
                ci.instructions(deepcopy(data))

    def test_exploration_cannot_target_an_unaffected_feature(self):
        data = self.pr_input()
        data["context"]["diff"][0]["path"] = "tools/agentic_qa/README.md"
        order = [item["key"] for item in data["context"]["cases"]]
        self.ask.return_value = "operator", dict(order=order, explore=["startup", "sidebar"])
        with self.assertRaisesRegex(ValueError, "scope"):
            ci.instructions(deepcopy(data))
        self.ask.return_value = "operator", dict(order=order, explore=[])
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

    def test_personal_stable_review_requires_a_separate_comment_on_the_frozen_proof(self):
        plan = plan_for("stable")
        manual = [dict(user=73892113, comment=123, screenshot="image")]
        fingerprint = digest({"plan": digest(plan), "manual": manual})
        comment = dict(id=999, body="floorp-qa-reviewed-v1 " + fingerprint,
                       commit_id=HEAD, user=dict(id=73892113, type="User"), created_at="t", updated_at="t")
        def verify(comments):
            return ci.stable_image_review(plan, manual, comments)
        self.assertEqual(verify([comment])["user"], 73892113)
        for value in ("", "42", "073892113", "738921130"):
            with patch.dict(os.environ, QA_MAINTAINERS=value), self.assertRaises(ValueError):
                verify([comment])
        with self.assertRaises(ValueError):
            verify([dict(comment, user=dict(id=73892113, type="Bot"))])
        for rows in ([], [dict(comment, user=dict(id=42, type="User"))], [dict(comment, updated_at="u")],
                     [dict(comment, commit_id=MAIN)], [comment, comment]):
            with self.assertRaises(ValueError):
                verify(rows)
        manual[0]["screenshot"] = "replacement"
        with self.assertRaises(ValueError):
            verify([comment])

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
            ("operator", {"order": order, "explore": []}),
            ("observer", {"findings": []}),
        ]
        plan = ci.instructions(data)
        self.assertEqual([c.args[0].splitlines()[1] for c in self.ask.call_args_list],
                         [f"name: floorp-qa-{role}" for role in ("create", "audit", "run")])
        self.assertIn(delta, self.ask.call_args_list[1].args[1]["cases"])
        self.assertEqual(plan["audit"]["digest"], digest(plan["cases"]))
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
            ("runner", {"order": [i["key"] for i in context["cases"]], "explore": []}),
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
            automated = [item for item in batch(plan, target) if item["automation"] == "auto"]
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
        return artifacts

    def test_agent_cannot_pass_a_failed_browser_case(self):
        plan = self.pr_plan()
        self.evidence(plan, status="fail")
        with self.assertRaisesRegex(ValueError, "Product failure"):
            ci.check_results(plan)
        self.assertFalse((ci.ARTIFACT / "verdict.json").exists())
        self.sleep.assert_not_called()

    def test_manual_confirmation_is_finite_and_current(self):
        plan = self.pr_plan()
        self.evidence(plan, status="blocked")
        item = next(i for i in batch(plan, TARGET) if i["key"] == "common.smoke")
        data = dict(binding=digest(binding(plan, TARGET, item)), measured=item["expect"],
                    **manual_identity(plan, item),
                    observed="Navigation, tab and window round trips completed on this build",
                    status="pass", screenshot=base64.b64encode(screenshot()).decode())
        comment = dict(id=555, commit_id=HEAD, user={"id": 73892113, "type": "User"}, created_at="t", updated_at="t",
                       body="floorp-qa-v1\n" + json.dumps(data))
        self.sleep.side_effect = lambda _: self.comments.append(comment)
        summary = ci.check_results(plan)
        self.sleep.assert_called_once_with(30)
        self.assertEqual(summary["manual"][0]["comment"], 555)
        self.ask.return_value = "observer", {"findings": []}
        ci.observe(plan, summary)
        review = self.ask.call_args.args[1]
        self.assertNotIn(data["observed"], json.dumps(review))
        self.assertNotIn(data["screenshot"], json.dumps(review))
        ci.recheck_evidence(plan, summary)
        earlier = [dict(comment, id=i, body="Other comment") for i in range(1, 101)]
        self.comments = earlier + [comment]
        ci.recheck_evidence(plan, summary)
        self.comments = [comment] + earlier + [dict(comment, id=556)]
        with self.assertRaisesRegex(ValueError, "Ambiguous"):
            ci.recheck_evidence(plan, summary)
        for changed in ([], [dict(comment, user=dict(id=42, type="User"))], [comment, comment], [dict(comment, id=556)], [dict(comment, updated_at="edited")]):
            self.comments = changed
            with self.assertRaises(ValueError):
                ci.recheck_evidence(plan, summary)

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

    def test_slow_comment_listing_cannot_extend_deadline(self):
        plan = self.pr_plan()
        self.evidence(plan, status="blocked")
        with patch("controller.time.monotonic", side_effect=[0, 1, 601]), self.assertRaisesRegex(
                ValueError, "retrieval exceeded"):
            ci.check_results(plan)
        self.sleep.assert_not_called()

    def test_manual_without_confirmation_expires(self):
        plan = self.pr_plan()
        self.evidence(plan, status="blocked")
        with self.assertRaisesRegex(ValueError, "maintainer confirmation"):
            ci.check_results(plan)
        self.assertEqual(self.sleep.call_count, 20)
        self.assertFalse((ci.ARTIFACT / "verdict.json").exists())

    def test_later_product_failure_precedes_wait_for_an_earlier_display_outage(self):
        plan = self.pr_plan()
        self.assertEqual(next(iter(plan["candidates"])), TARGET)
        self.evidence(plan, status="blocked", failure_target="windows-x64")
        self.github.reset_mock()
        with self.assertRaisesRegex(ValueError, "Product failure"):
            ci.check_results(plan)
        self.sleep.assert_not_called()
        self.github.assert_not_called()

    def test_optional_manual_and_exploration_do_not_fetch_confirmations(self):
        item = dict(TRACKED["common.smoke"], id="layout", required=False, automation="manual",
                    modes=["pr"], targets=["windows-x64"],
                    exclusions={"linux-x64": "Windows title bar", "macos-arm64": "Windows title bar"},
                    steps=["Inspect the Windows title bar at 200% zoom"],
                    expect={"criterion": "All window buttons remain readable"})
        for field in ("source", "key"):
            item.pop(field)
        with patch.dict(FILES, {"fixture/_qa/layout.yaml": json.dumps({"area": "windows", "items": [item]})}):
            plan = self.pr_plan()
        scheduled = self.ask.call_args.args[1]
        self.assertEqual(set(scheduled), {"cases", "impacted"})
        self.assertEqual(scheduled["impacted"], ["panel-sidebar.vertical-tabs"])
        self.assertIn(dict(key="windows.layout", targets=["windows-x64"], operations=[]), scheduled["cases"])
        self.assertTrue(any(i["steps"] == item["steps"] for i in plan["cases"]))
        self.evidence(plan, status="blocked", key="explore.interaction")
        self.comments = [{}] * 100
        self.github.reset_mock()
        report = ci.check_results(plan)
        self.github.assert_not_called()
        self.assertIn(["windows-x64", "windows.layout", "manual-required"], report["investigate"])
        self.assertIn([TARGET, "explore.interaction", "blocked"], report["investigate"])
        self.ask.return_value = "observer", {"findings": []}
        ci.observe(plan, report)
        for payload in (scheduled, self.ask.call_args.args[1]):
            for case in payload["cases"]:
                self.assertEqual(set(case), {"key", "targets", "operations"})
                self.assertTrue(set(case["targets"]) <= plan["candidates"].keys())
            self.assertNotIn(item["steps"][0], json.dumps(payload))
            self.assertNotIn(item["expect"]["criterion"], json.dumps(payload))

    def test_required_confirmation_rejects_incomplete_listing(self):
        plan = self.pr_plan()
        self.evidence(plan, status="blocked")
        for comments in ([{}] * 100, [{"id": i} for i in range(1, 501)],
                         [{"id": i} for i in range(1, 101)] + [{"id": 100}]):
            self.comments = comments
            with self.assertRaisesRegex(ValueError, "Incomplete manual confirmation listing"):
                ci.confirmations(plan)
        self.comments = [{}] * 100
        with self.assertRaisesRegex(ValueError, "Incomplete manual confirmation listing"):
            ci.check_results(plan)
        self.sleep.assert_not_called()

    def test_confirmation_pages_cover_the_maximum_matrix(self):
        plan = plan_for()
        items = [dict(plan["cases"][0], key=f"windows.layout-{i}", expect={"restored": True}) for i in range(240)]
        bindings = {digest(binding(plan, TARGET, item)): item for item in items}
        for i, proof in enumerate(reversed(bindings), 1):
            data = dict(binding=proof, **manual_identity(plan, bindings[proof]), measured={"restored": True}, observed="Selected tab returned after restart", status="pass",
                        screenshot=base64.b64encode(screenshot(i)).decode())
            self.comments.append(dict(id=i, commit_id=HEAD, user={"id": 42, "type": "User"},
                                      created_at="t", updated_at="t", body="floorp-qa-v1\n" + json.dumps(data)))
        self.github.reset_mock()
        manual = ci.manual_confirmations(plan, bindings, ci.confirmations(plan), {42})
        self.assertEqual([entry["binding"] for entry in manual], list(bindings))
        self.assertEqual(self.github.call_count, 3)

    def test_pr_through_verdict_rechecks_after_observation(self):
        plan = self.pr_plan()
        self.evidence(plan)
        summary = ci.check_results(plan)
        self.ask.return_value = "observer", {"findings": ["Inconsistent restored tab"]}
        with self.assertRaisesRegex(ValueError, "investigation"):
            ci.finalize(plan, summary, ci.observe(plan, summary))
        self.ask.return_value = "observer", {"findings": []}
        observation = ci.observe(plan, summary)
        with self.assertRaisesRegex(ValueError, "Independent observer"):
            ci.finalize(plan, summary, dict(observation, session=plan["executor"]))
        with patch.dict(self.status, id=222), self.assertRaises(ValueError):
            ci.finalize(plan, summary, observation)
        self.assertFalse((ci.ARTIFACT / "verdict.json").exists())
        ci.finalize(plan, summary, observation)
        result = read_json(ci.ARTIFACT / "verdict.json")
        self.assertEqual(result["verdict"], "pass")
        self.assertIn("fingerprint=" + digest(result), (self.work / "outputs").read_text())
        self.assertEqual(result["plan"], digest(plan))
        self.assertEqual(set(result["receipts"]), set(plan["candidates"]))
        expected = [(target, item["key"]) for target in plan["candidates"]
                    for item in [*plan["cases"], plan["exploration"]] if target in item["targets"]]
        self.assertCountEqual([(row["target"], row["key"]) for row in result["results"]], expected)

    def test_pr_commands_bind_the_review_to_the_uploaded_verdict(self):
        def command(name):
            with patch.object(ci.sys, "argv", ["controller.py", name]):
                ci.main()

        self.enterContext(patch.dict(os.environ, GITHUB_RUN_ID=str(RUN), GITHUB_RUN_ATTEMPT=str(ATTEMPT),
                                     GITHUB_ACTOR_ID="11", SOURCE_RUN="42", BUNDLE="", GITHUB_SHA=MAIN,
                                     GITHUB_STEP_SUMMARY=str(self.work / "summary.md")))
        command("prepare")
        cases = read_json(self.work / "input.json")["context"]["cases"]
        self.ask.return_value = "operator", dict(order=[c["key"] for c in cases], explore=[])
        command("plan")
        plan = read_json(ci.ARTIFACT / "plan.json")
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
        fingerprint = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertIn(fingerprint, (self.work / "summary.md").read_text())
        os.environ["QA_FINGERPRINT"] = fingerprint
        approval = dict(state="approved", user=dict(id=73892113, type="User"), comment=fingerprint,
                        environments=[dict(name="agentic-qa-pr-evidence")])
        self.github.side_effect = lambda url: [approval] if url == f"actions/runs/{RUN}/approvals" else self.get(url)
        command("confirm")
        with patch.dict(self.status, id=222), self.assertRaises(ValueError):
            command("confirm")
        path.write_text(json.dumps(dict(read_json(path), observer="unrelated")))
        with self.assertRaisesRegex(ValueError, "Invalid PR proof"):
            command("confirm")
