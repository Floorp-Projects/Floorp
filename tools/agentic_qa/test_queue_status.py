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
        pattern, = flow["on"]["workflow_run"]["workflows"]
        self.assertFalse(set(source["name"]).intersection(r"\*?![]"))
        self.assertEqual(pattern, source["name"].replace("+", r"\+"))
        self.assertEqual(source["on"]["merge_group"]["types"], ["checks_requested"])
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
