# SPDX-License-Identifier: MPL-2.0
"""No live API calls. Exercise the queue writer with synthetic GitHub responses."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import yaml

from contract import canonical, digest
import queue_status as q
from test_contract import ATTEMPT, BASE, HEAD, RUN, plan_for

QUEUE = "c" * 40
TREE = "d" * 40


class Reliability(unittest.TestCase):
    def test_report_is_read_only(self):
        path = Path(__file__).resolve().parents[2] / ".github/workflows/agentic_qa_queue.yml"
        report = yaml.load(path.read_bytes(), Loader=yaml.BaseLoader)["jobs"]["reliability"]
        self.assertEqual(report["permissions"], {"actions": "read", "checks": "read", "contents": "read"})
        self.assertIn("github.ref_protected", report["if"])
        self.assertEqual(report["steps"][0]["with"], {"ref": "${{ github.sha }}", "persist-credentials": "false"})

    def test_count_once_and_never_render_annotation_text(self):
        import evidence_summary
        prefix = f"https://api.github.com/repos/{q.REPOSITORY}/check-runs/"
        job = dict(check_run_url=prefix+"101", name="macos-integration", id=11, runner_id=42, run_attempt=2, conclusion="success",
                   created_at="2026-01-01T00:00:02Z", started_at="2026-01-01T00:00:08Z")
        msg = "Flaky browser test passed on one fresh-profile retry: browser-features/ui/a.test.ts"
        rows = {
            "actions/workflows/colocated_runner_test.yml/runs?status=completed&per_page=100":
                dict(workflow_runs=[dict(id=1, event="push"), dict(id=2, event="merge_group")]),
            "actions/runs/2/jobs?filter=all&per_page=100":
                dict(total_count=3, jobs=[job, dict(job, id=12, check_run_url=prefix+"102", runner_id=0, conclusion="cancelled")]),
            "check-runs/101/annotations?per_page=100":
                [dict(message=m) for m in (msg, msg, msg+"|bad", msg.replace("ui", "../unsafe"))],
            "check-runs/102/annotations?per_page=100":
                [dict(message="The job was not acquired by Runner of type hosted even after multiple attempts")],
        }
        report = evidence_summary.reliability(rows.__getitem__)
        self.assertIn("a.test.ts` | 1 |", report)
        self.assertNotIn("unsafe", report)
        self.assertNotIn("bad", report)
        self.assertIn("1 unassigned", report)
        self.assertIn("6 s", report)
        self.assertIn("truncated pages: 1", report)
        del rows["check-runs/101/annotations?per_page=100"]
        self.assertIn("Missing annotation sets: 1", evidence_summary.reliability(rows.__getitem__))
        job["check_run_url"] = "https://example.invalid/check-runs/101"
        with self.assertRaises(ValueError):
            evidence_summary.annotation_path(job)
        job["created_at"] = "bad"
        self.assertIn("Incomplete runs: 1", evidence_summary.reliability(rows.__getitem__))
        self.assertIn("Unavailable", evidence_summary.reliability({}.__getitem__))


class QueueContract(unittest.TestCase):
    def setUp(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.event = tmp / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_run",
            GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", GITHUB_SHA=BASE,
            GITHUB_EVENT_PATH=str(self.event), GITHUB_REPOSITORY=q.REPOSITORY,
            GITHUB_RUN_ID="9876", QA_ROLLOUT="enforce"))
        repo = dict(full_name=q.REPOSITORY, id=30)
        self.source = dict(event="merge_group", path=q.CI, repository=repo, head_repository=repo,
            status="completed", conclusion="success", head_branch="gh-readonly-queue/main/pr-123-" + BASE,
            head_sha=QUEUE, id=77, run_attempt=1, pull_requests=[])
        self.rules = dict(max_entries_to_build=1, max_entries_to_merge=1, merge_method="SQUASH")
        self.commit = dict(sha=QUEUE, parents=[dict(sha=BASE)], tree=dict(sha=TREE))
        self.pr = dict(state="OPEN", baseRefName="main", headRefOid=HEAD, title="Title", body="Body",
                       mergeQueueEntry=dict(position=1, headCommit=dict(oid=QUEUE)))
        self.status = dict(id=99, context=q.CONTEXT["enforce"], state="success",
            creator=dict(login="github-actions[bot]", id=41898282), target_url=q.RUNS + str(RUN))
        self.states = [self.status]
        self.run = dict(id=RUN, event="workflow_run", path=q.PR_QA, repository=repo, head_repository=repo,
            head_branch="main", head_sha=BASE, run_attempt=ATTEMPT, status="completed", conclusion="success")
        self.plan = dict(plan_for(), change=dict(description="Title\nBody"), feedback={})
        self.visual = dict(findings=[], session="observer", visual=dict.fromkeys(self.plan["candidates"], {}))
        self.verified = dict(results=[], receipts={}, investigate=[])
        self.verdict = dict(self.verified, verdict="pass", plan=digest(self.plan), observer="observer",
                            observation_sha=digest(self.visual))
        self.receipt = dict(schema=1, run=RUN, attempt=ATTEMPT, status_id=99, mode="enforce", pr=123,
            base=BASE, head=HEAD, description_sha=hashlib.sha256(b"Title\nBody").hexdigest(),
            tree=TREE, verdict="pass", plan_sha=digest(self.plan), verdict_id=11)
        self.items = [dict(name=f"qa-{kind}-{RUN}-{ATTEMPT}", id=index, expired=False, size_in_bytes=7,
                           digest="sha256:" + "1"*64, workflow_run=dict(id=RUN, head_sha=BASE))
                      for index, kind in [(10, "status"), (11, "verdict")]]
        self.api = self.enterContext(patch.object(q, "github_api", side_effect=lambda path: {
            "rules/branches/main": [dict(type="merge_queue", parameters=self.rules)],
            "git/commits/" + QUEUE: self.commit,
            "git/commits/" + HEAD: dict(sha=HEAD, tree=dict(sha=TREE)),
            f"commits/{HEAD}/statuses?per_page=100": self.states,
            f"actions/runs/{RUN}": self.run,
            f"actions/runs/{RUN}/artifacts?per_page=100": dict(total_count=len(self.items), artifacts=self.items),
        }[path]))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        self.posts = []

        def gh(*args):
            if args[0] == "graphql":
                return canonical(dict(data=dict(repository=dict(pullRequest=self.pr))))
            self.posts.append(args)

        def unpack(archive, folder, limit, name):
            if name == "offline.json":
                (folder / name).write_bytes(canonical(self.offline))
                return
            blobs = {"receipt": self.receipt} if name else dict(plan=self.plan, observations=self.visual,
                                                               verified=self.verified, verdict=self.verdict)
            for key, obj in blobs.items():
                (folder / (key + ".json")).write_bytes(canonical(obj))

        self.enterContext(patch.object(q, "gh", gh))
        self.enterContext(patch.object(q.transport, "unpack", unpack))
        self.enterContext(patch.object(q.transport, "download",
                                      side_effect=lambda url, path, sha, limit: path.write_bytes(b"archive")))
        self.sleep = self.enterContext(patch.object(q.time, "sleep", side_effect=AssertionError("unexpected wait")))

    def run_event(self):
        self.event.write_bytes(canonical(dict(action="completed", workflow_run=self.source)))
        q.main()

    def bind_plan(self):
        self.receipt["plan_sha"] = digest(self.plan)
        self.verdict["plan"] = digest(self.plan)

    def use_daylight_plan(self, protocol):
        import design_schema
        from contract import AUTOMATION_DEVICE_EXCLUSIONS
        from test_cases import TRACKED
        if protocol == "migration":
            from test_mira_worker import automation_rows
            rows = automation_rows()
        else:
            from test_mira_worker import beta_row
            rows = [beta_row()]
        design = design_schema.offline_plan(rows)
        items = [dict(TRACKED[key]) for key in ("common.smoke", "common.two-window-restart")]
        fixed = design["fixed"]
        proof = dict(artifact=333, attempt=1, run=23, tree=TREE)
        automation = dict(schema=1, workflow=".github/workflows/daylight-os-tests.yml", event="pull_request",
                          run=456, attempt=1, tree=TREE, jobs={"check": 501, "beta-review": 502},
                          host=dict(run=23, attempt=1, tree=TREE, job=301, step=7))
        audit = dict(self.plan["audit"], design=design, infrastructure=proof,
                     daylight_tests=automation, daylight_excluded=sorted(AUTOMATION_DEVICE_EXCLUSIONS),
                     digest=digest(items), candidates=digest(self.plan["candidates"]))
        self.plan.update(cases=items, audit=audit, order=[item["key"] for item in items],
                         probe=design_schema.fixed_probe(items, fixed))
        self.plan["change"]["diff"] = [dict(path=row["filename"], status=row["status"],
                                            patch=row["patch"], incomplete=False) for row in rows]
        self.bind_plan()
        return proof, automation

    def test_timeout_warning_still_requires_same_passing_pr_in_queue(self):
        import design_schema
        import mira_worker
        from test_cases import TRACKED
        from test_flexible import CHANGE
        proposal = mira_worker.timeout_proposal([CHANGE])
        items = [dict(row) for row in TRACKED.values()
                 if "pr" in row["modes"] and row["automation"] != "device"]
        self.plan["audit"].update(design=proposal, digest=digest(items))
        self.plan.update(cases=items, order=[item["key"] for item in items],
                         probe=design_schema.fixed_probe(items, proposal["fixed"]))
        self.plan["change"]["diff"] = [dict(path=CHANGE["filename"], status="modified",
                                            patch=CHANGE["patch"], incomplete=False)]
        self.verified["results"].extend(dict(target=t, key=c["key"], status="pass")
                                        for c in items for t in proposal["fixed"]["targets"])
        self.bind_plan()
        self.run_event()
        self.assertIn("state=success", self.posts[-1])
        for obj, change in ((self.status, dict(state="failure")), (self.receipt, dict(head=QUEUE)),
                            (self.commit, dict(tree=dict(sha=HEAD))), (self.visual, dict(findings=["defect"])),
                            (self.verdict, dict(verdict="failure")), (self.receipt, dict(verdict="warn")),
                            (self.receipt, dict(plan_sha="0"*64))):
            with self.subTest(change=change), patch.dict(obj, change):
                self.blocked()
        self.plan["audit"]["design"]["fixed"]["targets"].pop()
        self.bind_plan()
        self.blocked()

    def test_publishes_only_to_live_queue_sha(self):
        self.run_event()
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.posts[0][0], f"repos/{q.REPOSITORY}/statuses/{QUEUE}")
        self.assertIn("state=success", self.posts[0])
        self.assertIn("context=" + q.CONTEXT["enforce"], self.posts[0])

    def test_offline_queue_checks_exact_current_measurements(self):
        from design_schema import INFRASTRUCTURE
        proof = dict(artifact=333, attempt=1, run=23, tree=TREE)
        self.offline = {k: self.receipt[k] for k in ("base", "head", "pr", "description_sha", "run", "attempt")}
        self.offline.update(mode="offline-qa", review_id=91, source_run=55, measurement=proof,
                            design=dict(scope="offline-qa", infrastructure=list(INFRASTRUCTURE)))
        self.items[1]["name"] = f"qa-plan-{RUN}-{ATTEMPT}"
        self.receipt.update(verdict="offline-qa", plan_sha=digest(self.offline))
        with patch("queue_status.current_review") as review, patch("infra_evidence.collect", return_value=proof) as collect:
            self.run_event()
            self.assertIn("state=success", self.posts[-1])
            for edit in (dict(head=BASE), dict(review_id=0), dict(design={}), dict(attempt=ATTEMPT+1)):
                with patch.dict(self.offline, edit), patch.dict(self.receipt, plan_sha=digest(self.offline)):
                    self.blocked()
            review.side_effect = ValueError("superseded")
            self.blocked()
            review.side_effect = None
            collect.return_value = dict(proof, attempt=2)
            self.blocked()

    def test_daylight_queue_rechecks_pr_and_merge_group_test_evidence(self):
        proof, automation = self.use_daylight_plan("migration")
        queued = dict(automation, event="merge_group", run=789,
                      host=dict(run=77, attempt=1, tree=TREE, job=301, step=7))
        integration = dict(self.source)
        page = dict(total_count=1, workflow_runs=[integration])
        endpoint = f"actions/workflows/colocated_runner_test.yml/runs?event=merge_group&head_sha={QUEUE}&per_page=100"
        api = self.api.side_effect
        self.api.side_effect = lambda path: page if path == endpoint else api(path)
        def stream(final=queued):
            return [automation, queued, automation, final]
        with patch("queue_status.current_review") as review, \
                patch("infra_evidence.collect", return_value=proof) as infra, \
                patch("controller.collect_daylight_tests", side_effect=stream()) as tests:
            self.run_event()
            self.assertIn("state=success", self.posts[-1])
            self.assertEqual(tests.call_count, 4)
            calls = tests.call_args_list
            self.assertEqual(calls[0].args[:3], (123, BASE, HEAD))
            self.assertEqual(calls[0].args[4], proof)
            self.assertEqual(calls[0].kwargs, {})
            self.assertEqual(calls[1].args[4], dict(run=77, attempt=1, tree=TREE))
            self.assertEqual(calls[1].kwargs, dict(event="merge_group", queue_sha=QUEUE, wait=True,
                                                   queue_branch="gh-readonly-queue/main/pr-123-" + BASE))
            self.assertEqual(calls[2].kwargs, {})
            self.assertEqual(calls[3].kwargs, {**calls[1].kwargs, "wait": False})
            infra.assert_called_with(123, BASE, HEAD)
            def reset():
                tests.side_effect = stream()
            edits = (
                dict(run_attempt=2), dict(run_attempt=2, status="in_progress", conclusion=None),
                dict(status="in_progress", conclusion=None),
                dict(id=78), dict(conclusion="failure"), dict(event="pull_request"), dict(path="other"),
                dict(head_sha=BASE), dict(head_branch="gh-readonly-queue/main/pr-122-" + BASE),
                dict(head_branch="gh-readonly-queue/main/pr-123-" + HEAD),
                dict(repository=dict(id=30, full_name="other/repo")),
                dict(head_repository=dict(id=31, full_name=q.REPOSITORY)),
                dict(repository=dict(id=31, full_name=q.REPOSITORY),
                     head_repository=dict(id=31, full_name=q.REPOSITORY)),
            )
            for edit in edits:
                with self.subTest(protocol="migration", edit=edit), patch.dict(integration, edit):
                    reset()
                    self.blocked()
            replacement = [integration, dict(integration, id=78)]
            for total, rows in ((0, []), (2, page["workflow_runs"]), (2, replacement)):
                reset()
                with self.subTest(inventory=(total, len(rows))), patch.dict(
                        page, total_count=total, workflow_runs=rows):
                    self.blocked()
            tests.side_effect = [dict(automation, run=457), queued]
            self.blocked()
            tests.side_effect = [automation, ValueError]
            self.blocked()
            tests.side_effect = [automation, dict(queued, event="pull_request")]
            self.blocked()
            for replacement in (dict(automation, attempt=2), dict(automation, run=457), ValueError):
                tests.side_effect = [automation, queued, replacement]
                self.blocked()
            for replacement in (dict(queued, attempt=2), dict(queued, run=790),
                                dict(queued, event="pull_request"), ValueError("failed"),
                                ValueError("pending")):
                tests.side_effect = stream(replacement)
                self.blocked()
            reset()
            review.side_effect = [None, ValueError]
            self.blocked()
            review.side_effect = None
            reset()
            infra.side_effect = [proof, dict(proof, attempt=2)]
            self.blocked()
            infra.side_effect = None
            from contract import DAYLIGHT
            with patch.dict(DAYLIGHT, {"daylight.future-device": {}}):
                self.blocked()
            for key in ("daylight_tests", "infrastructure"):
                saved = self.plan["audit"].pop(key)
                self.bind_plan()
                self.blocked()
                self.plan["audit"][key] = saved
                self.bind_plan()
                reset()
            for key in ("common.smoke", "common.two-window-restart"):
                cases = self.plan["cases"]
                self.plan["cases"] = [item for item in cases if item["key"] != key]
                self.plan["audit"]["digest"] = digest(self.plan["cases"])
                self.bind_plan()
                self.blocked()
                self.plan["cases"] = cases
                self.plan["audit"]["digest"] = digest(cases)
                self.bind_plan()
                reset()
            self.use_daylight_plan("beta-update")
            reset()
            self.run_event()
            with self.subTest(protocol="beta-update", integration="rerun"), patch.dict(integration,
                    dict(run_attempt=2, status="in_progress", conclusion=None)):
                reset()
                self.blocked()
            review.side_effect = ValueError
            self.blocked()
            review.side_effect = None
            infra.return_value = dict(proof, attempt=2)
            self.blocked()
            self.sleep.assert_not_called()

    def test_machine_review_recheck_revalidates_automation_tree_pins(self):
        import mira_audit
        record = dict(pr=123, base=BASE, head=HEAD, review_id=91,
                      design=dict(cases=[], fixed=dict(areas=["common"]), protocol="migration", infrastructure=[]))
        pr = dict(number=123)
        changes = [dict(filename=".github/daylight/beta.json")]
        responses = {
            "pulls/123": pr,
            "pulls/123/reviews/91": dict(id=91, body="header\nDAYLIGHT_SCOPE=AUTOMATION\n<pre>review</pre>"),
        }
        with patch.object(q, "github_api", side_effect=lambda endpoint: responses[endpoint]), \
                patch("controller.pr_changes", return_value=changes), \
                patch("mira_audit.verify", return_value=91), \
                patch("mira_audit.header", return_value="header\n"), \
                patch("mira_audit.signed_design", return_value=record["design"]), \
                patch("controller.recovered_changes", return_value=changes) as recovered, \
                patch("controller.automation_tree_binding") as binding:
            self.assertIs(q.current_review(record), pr)
        recovered.assert_called_once_with(changes, BASE, HEAD)
        binding.assert_called_once_with("migration", changes, BASE, HEAD)
        record["design"] = dict(scope="offline-qa", infrastructure=[])
        responses["pulls/123/reviews/91"]["body"] = "header\nDAYLIGHT_SCOPE=UNAFFECTED\n<pre>review</pre>"
        with patch.object(q, "github_api", side_effect=lambda endpoint: responses[endpoint]), \
                patch("controller.pr_changes", return_value=changes), \
                patch("mira_audit.verify", return_value=91), \
                patch("mira_audit.header", return_value="header\n"), \
                patch("mira_audit.signed_design", return_value=record["design"]), \
                patch("controller.automation_tree_binding") as binding:
            q.current_review(record)
        binding.assert_not_called()

    def test_exempt_still_requires_a_bound_receipt(self):
        self.receipt.update(verdict="exempt", plan_sha="", verdict_id=0)
        self.items.pop()
        self.run_event()
        self.assertIn("state=success", self.posts[-1])
        self.pr["body"] = "changed"
        self.blocked()

    def blocked(self):
        with self.assertRaises(ValueError):
            self.run_event()
        self.assertIn("state=failure", self.posts[-1])

    def test_wrong_event_cannot_redirect_writer(self):
        for key, value in (("path", "other"), ("event", "push"), ("head_branch", "pr-123"),
                           ("head_sha", "../other"), ("head_repository", {"full_name": "other"})):
            with self.subTest(key=key), patch.dict(self.source, {key: value}), self.assertRaises(ValueError):
                self.run_event()
        self.assertFalse(self.posts)

    def test_unsafe_reuse_fails_closed(self):
        for obj, changes in [
            (self.rules, dict(max_entries_to_build=2)), (self.rules, dict(max_entries_to_merge=2)),
            (self.commit, dict(parents=[dict(sha=HEAD)])), (self.commit, dict(tree=dict(sha=HEAD))),
            (self.pr, dict(mergeQueueEntry=None)), (self.pr, dict(title="new")), (self.pr, dict(state="CLOSED")),
            (self.pr["mergeQueueEntry"], dict(position=2)), (self.pr["mergeQueueEntry"], dict(headCommit=dict(oid=HEAD))),
            (self.source, dict(conclusion="failure")), (self.status, dict(state="failure")),
            (self.status, dict(creator=dict(login="github-actions[bot]", id=1))),
            (self.status, dict(target_url="https://example.org/1")), (self.run, dict(head_sha=HEAD)),
            (self.run, dict(path=q.CI)), (self.run, dict(conclusion="failure")),
            (self.items[0], dict(expired=True)), (self.items[1], dict(id=51)),
            (self.receipt, dict(status_id=55)), (self.receipt, dict(mode="shadow")), (self.receipt, dict(pr=124)),
            (self.receipt, dict(head=QUEUE)), (self.receipt, dict(plan_sha="0"*64)),
            (self.receipt, dict(attempt=4)), (self.receipt, dict(verdict="failure")),
            (self.receipt, dict(verdict="daylight-tests")),
            (self.plan, dict(base=QUEUE)), (self.visual, dict(findings=["unresolved"])),
            (self.verdict, dict(verdict="failure")),
        ]:
            with self.subTest(change=changes), patch.dict(obj, changes):
                self.blocked()

    def test_no_fallback_to_old_success_or_shadow(self):
        self.states.insert(0, dict(self.status, state="failure"))
        self.blocked()
        self.states[:] = [dict(self.status, context=q.CONTEXT["shadow"])]
        self.sleep.side_effect = None
        with patch.object(q.time, "monotonic", side_effect=[0, 1, 301]):
            self.blocked()
        self.sleep.assert_called_once_with(15)
        self.receipt["mode"] = "shadow"
        with patch.dict(os.environ, QA_ROLLOUT="shadow"):
            self.run_event()
        self.assertIn("context=" + q.CONTEXT["shadow"], self.posts[-1])

    def test_waits_for_receipt_and_rechecks_latest_status(self):
        self.run["status"] = "in_progress"
        self.sleep.side_effect = lambda _: self.run.update(status="completed")
        self.run_event()
        self.sleep.assert_called_once_with(15)
        self.assertIn("state=success", self.posts[-1])
        with patch.object(q, "latest", side_effect=[(99, RUN), (100, RUN)]):
            self.blocked()

    def test_queue_advance_and_changed_main_block_reuse(self):
        self.commit["tree"]["sha"] = self.receipt["tree"] = "e" * 40
        self.blocked()  # Even a matching receipt cannot override the actual PR tree.
        self.commit["tree"]["sha"] = self.receipt["tree"] = TREE
        with patch.object(q, "current_main", side_effect=[BASE, "e" * 40]):
            self.blocked()

    def test_only_protected_main_is_checked_out(self):
        path = Path(__file__).resolve().parents[2] / ".github/workflows/agentic_qa_queue.yml"
        flow = yaml.load(path.read_bytes(), Loader=yaml.BaseLoader)
        self.assertEqual(set(flow["on"]), {"workflow_run"})
        self.assertEqual(flow["on"]["workflow_run"]["types"], ["completed"])
        self.assertNotIn("branches", flow["on"]["workflow_run"])
        source = yaml.load((path.parent / "colocated_runner_test.yml").read_bytes(), Loader=yaml.BaseLoader)
        # GitHub treats workflows as globs. Raw equality alone passed when
        # the literal plus in the CI title prevented every notification.
        pattern, qa = flow["on"]["workflow_run"]["workflows"]
        self.assertEqual(qa, "PR Agentic QA")
        self.assertFalse(set(source["name"]).intersection(r"\*?![]"))
        self.assertEqual(pattern, source["name"].replace("+", r"\+"))
        self.assertEqual(source["on"]["merge_group"]["types"], ["checks_requested"])
        recover = flow["jobs"]["recover"]
        self.assertEqual(recover["permissions"], {"actions": "write", "contents": "read",
                         "checks": "read", "pull-requests": "read", "statuses": "read"})
        self.assertIn("github.ref_protected", recover["if"])
        self.assertEqual(recover["steps"][0]["with"], {"ref": "${{ github.sha }}", "persist-credentials": "false"})
        job = flow["jobs"]["queue"]
        self.assertIn(f"github.event.workflow_run.path == '{q.CI}'", job["if"])
        self.assertIn("github.event.workflow_run.head_repository.id == github.event.repository.id", job["if"])
        self.assertIn("github.event.workflow_run.event == 'merge_group'", job["if"])
        self.assertIn("startsWith(github.event.workflow_run.head_branch, 'gh-readonly-queue/main/pr-')", job["if"])
        self.assertIn("github.ref_protected", job["if"])
        self.assertNotIn("secrets", str(flow))
        self.assertEqual(job["permissions"], {"actions": "read", "contents": "read",
                                             "pull-requests": "read", "statuses": "write"})
        checkout, = [s["with"] for s in job["steps"] if "uses" in s]
        self.assertEqual(checkout, {"ref": "${{ github.sha }}", "persist-credentials": "false"})


class Recovery(unittest.TestCase):
    def setUp(self):
        import infra_evidence as ev
        repo = dict(full_name=q.REPOSITORY, id=1)
        self.run = dict(event="pull_request", path=q.CI, id=7, status="completed", conclusion="success",
                        repository=repo, head_repository=repo, head_sha=HEAD, run_attempt=1, pull_requests=[],
                        referenced_workflows=[dict(path=ev.PREFIX + TREE, ref="refs/pull/9/merge", sha=TREE)])
        self.pr = dict(state="open", head=dict(sha=HEAD), base=dict(sha=BASE, ref="main"))
        self.status = dict(context=q.CONTEXT["enforce"], state="pending", target_url=q.RUNS+"23",
                           creator=dict(id=41898282, login="github-actions[bot]"), description="Waiting for integration 7")
        self.mac = dict(check_run_url=f"https://api.github.com/repos/{q.REPOSITORY}/check-runs/80",
                        id=8, name="macos-integration", steps=[], runner_name="", runner_id=0,
                        labels=["macos-26-intel"], conclusion="cancelled")
        self.marker = dict(name="qa-waiting-23-9-7", expired=False, workflow_run=dict(id=23, head_sha=BASE))
        self.api = {
            "pulls/9": self.pr, f"commits/{HEAD}/statuses?per_page=100": [self.status],
            "actions/runs/23/artifacts?per_page=100": dict(artifacts=[self.marker]),
            "check-runs/80/annotations?per_page=100": [
                dict(message="The job was not acquired by Runner of type hosted even after multiple attempts")],
        }
        self.enterContext(patch.object(q, "github_api", side_effect=self.api.__getitem__))
        self.enterContext(patch("pr_build.verify_pr_identity"))
        self.enterContext(patch("pr_build._merge_binding"))
        self.enterContext(patch.object(ev, "inventory", return_value=dict(workflow_runs=[self.run])))
        self.jobs = self.enterContext(patch.object(ev, "_pages", return_value=[self.mac]))
        self.writer = self.enterContext(patch.object(q, "writer", return_value=1))

    def target(self):
        return q.recovery_target(self.run, "enforce", BASE)

    def test_both_completion_orders_scheduled_fallback_and_last_second_change(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=BASE,
                                     GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                     GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", QA_ROLLOUT="enforce"))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        send = self.enterContext(patch.object(q, "gh"))
        self.api["actions/runs/7"] = self.run

        def lookup(endpoint):
            if endpoint.startswith("actions/workflows/"):
                return dict(workflow_runs=[self.run])
            return self.api[endpoint]
        self.enterContext(patch.object(q, "github_api", side_effect=lookup))

        def dispatch(source):
            send.reset_mock()
            path.write_bytes(canonical(dict(action="completed", workflow_run=source)))
            q.recover()

        qa = dict(id=23, path=q.PR_QA, event="workflow_run")
        self.run.update(status="in_progress")
        dispatch(qa)
        send.assert_not_called()
        self.run.update(status="completed")
        dispatch(self.run)
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")
        with patch.dict(self.status, description="Evaluating current PR and test design"):
            dispatch(self.run)
            send.assert_not_called()
        for source in [qa, dict(id=99, path=q.CI, event="schedule")]:
            dispatch(source)
            send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")
        self.writer.side_effect = [1, 2]
        dispatch(self.run)
        send.assert_not_called()
        self.run.update(conclusion="failure")
        dispatch(self.run)
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/jobs/8/rerun")

    def test_only_current_pending_qa_once(self):
        self.assertEqual(self.target(), "runs/23/rerun")
        for obj, field, bad in [(self.status, "state", "failure"), (self.status, "description", "Waiting for integration 8"),
                                (self.status, "target_url", q.RUNS+"23/jobs/1"), (self.marker, "expired", True),
                                (self.marker, "name", "qa-waiting-23-8-7"), (self.pr["head"], "sha", TREE),
                                (self.run, "path", q.PR_QA), (self.run, "event", "push")]:
            with self.subTest(field=field), patch.dict(obj, {field: bad}):
                self.assertIsNone(self.target())
        with patch.dict(self.api, {"actions/runs/23/artifacts?per_page=100": dict(artifacts=[])}):
            self.assertIsNone(self.target())
        with patch.dict(self.pr["base"], sha=TREE):
            self.assertEqual(self.target(), "runs/23/rerun")
            with patch("pr_build._merge_binding", side_effect=ValueError("bad merge")), self.assertRaises(ValueError):
                self.target()
        self.writer.return_value = 2
        self.assertIsNone(self.target())

    def test_recover_only_unallocated_job_and_refresh_probes(self):
        self.run["conclusion"] = "failure"
        self.status["state"] = "success"
        self.assertEqual(self.target(), "jobs/8/rerun")
        for field, value in [("steps", [{}]), ("runner_id", 42), ("conclusion", "failure"),
                             ("runner_name", "hosted"), ("labels", ["self-hosted"]),
                             ("check_run_url", "https://example.org/check-runs/80"), ("check_run_url", None)]:
            with self.subTest(field=field), patch.dict(self.mac, {field: value}):
                self.assertIsNone(self.target())
        with patch.dict(self.api, {"check-runs/80/annotations?per_page=100": []}):
            self.assertIsNone(self.target())
        self.run.update(run_attempt=2)
        self.assertIsNone(self.target())
        self.run.update(conclusion="success")
        self.status["state"] = "pending"
        measure = dict(name="infrastructure / measure", id=10, conclusion="success")
        attempts = [[self.mac, measure], [dict(name="macos-integration", conclusion="success"), dict(measure, id=11)]]
        pages = {f"actions/runs/7/attempts/{i}/jobs?per_page=100": rows
                 for i, rows in enumerate(attempts, 1)}

        def lookup(endpoint, key):
            self.assertEqual(key, "jobs")
            return pages[endpoint]

        self.jobs.side_effect = lookup
        artifacts = self.api["actions/runs/7/artifacts?per_page=100"] = dict(
            total_count=1, artifacts=[dict(name="qa-infrastructure-7-1")])
        self.assertEqual(self.target(), "jobs/11/rerun")
        artifacts["artifacts"][0]["name"] = "qa-infrastructure-7-2"
        self.assertEqual(self.target(), "runs/23/rerun")
        self.run.update(run_attempt=3)
        self.writer.return_value = 2
        self.assertIsNone(self.target())
