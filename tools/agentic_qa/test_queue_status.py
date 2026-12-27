# SPDX-License-Identifier: MPL-2.0
"""No live API calls. Exercise the queue writer with synthetic GitHub responses."""
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import yaml

from contract import canonical, digest
import pr_build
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

    def test_latest_reads_the_current_context_across_the_status_page_boundary(self):
        first_endpoint = f"commits/{HEAD}/statuses?per_page=100"
        second_endpoint = first_endpoint + "&page=2"
        for position in (100, 101):
            with self.subTest(position=position):
                fillers = [dict(id=1000 - index, context="unrelated", state="success")
                           for index in range(position - 1)]
                first = fillers if position == 101 else fillers + [self.status]
                second = [self.status] if position == 101 else []

                def api(endpoint):
                    if endpoint == first_endpoint:
                        return first
                    if endpoint == second_endpoint:
                        return second
                    raise AssertionError(endpoint)

                with patch.object(q, "github_api", side_effect=api):
                    self.assertEqual(q.latest(HEAD, "enforce"), (99, RUN))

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
        self.assertNotIn("PR QA candidate", flow["on"]["workflow_run"]["workflows"])
        self.assertIn("github.event.workflow_run.conclusion == 'success'", recover["if"])
        self.assertNotIn("github.event.workflow_run.path == '.github/workflows/pr_qa_candidate.yml'", recover["if"],
                         "Package completion already starts a fresh PR QA evaluation")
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
        self.status = dict(id=101, context=q.CONTEXT["enforce"], state="pending", target_url=q.RUNS+"23",
                           creator=dict(id=41898282, login="github-actions[bot]"), description="Waiting for integration 7")
        self.statuses = [self.status]
        self.mac = dict(check_run_url=f"https://api.github.com/repos/{q.REPOSITORY}/check-runs/80",
                        id=8, name="macos-integration", steps=[], runner_name="", runner_id=0,
                        labels=["macos-26-intel"], conclusion="cancelled")
        self.marker = dict(name="qa-waiting-23-1-9-7", id=91, expired=False, size_in_bytes=7,
                           digest="sha256:" + "2" * 64, workflow_run=dict(id=23, head_sha=BASE))
        self.package = dict(self.run, id=51956711561, path=q.PR_CANDIDATE, head_branch="topic", workflow_id=123,
                            display_title="QA candidate for PR 9", pull_requests=[dict(number=9)],
                            referenced_workflows=[])
        self.metadata = dict(self.package, id=51956933801, display_title="Metadata only")
        self.api = {
            "pulls/9": self.pr, f"commits/{HEAD}/statuses?per_page=100": self.statuses,
            "actions/runs/23/artifacts?per_page=100": dict(total_count=1, artifacts=[self.marker]),
            (f"actions/workflows/agentic_qa_pr.yml/runs?event=workflow_run&head_sha={BASE}&per_page=100"):
                dict(total_count=0, workflow_runs=[]),
            "check-runs/80/annotations?per_page=100": [
                dict(message="The job was not acquired by Runner of type hosted even after multiple attempts")],
        }
        self.enterContext(patch.object(q, "github_api", side_effect=self.api.__getitem__))
        self.enterContext(patch("pr_build.verify_pr_identity"))
        self.enterContext(patch("pr_build._merge_binding"))
        self.enterContext(patch.object(ev, "inventory", return_value=dict(workflow_runs=[self.run])))
        self.jobs = self.enterContext(patch.object(ev, "_pages", return_value=[self.mac]))
        self.real_writer = q.writer
        self.writer = self.enterContext(patch.object(q, "writer", return_value=1))
        self.waiting_payload_edits = {}

        def download(url, path, sha, limit):
            self.assertTrue(url.startswith("actions/artifacts/"))
            path.write_bytes(b"archive")

        def unpack(archive, folder, limit, expected_name=None):
            parts = archive.name[:-4].split("-")
            if parts[1] == "package":
                kind, numbers = "package", parts[3:]
            else:
                kind, numbers = "integration", parts[2:]
            if len(numbers) == 3:
                run, pr, waiting = map(int, numbers)
                payload = dict(mode="waiting", pr=pr, integration=waiting)
            else:
                run, attempt, pr, waiting = map(int, numbers)
                payload = dict(schema=1, mode="waiting", waiting_kind=kind, run=run, attempt=attempt,
                               base=BASE, head=HEAD, pr=pr, waiting=waiting)
            payload.update(self.waiting_payload_edits)
            (folder / (expected_name or "waiting.json")).write_bytes(canonical(payload))

        self.enterContext(patch.object(q.transport, "download", side_effect=download))
        self.enterContext(patch.object(q.transport, "unpack", side_effect=unpack))

    def target(self):
        return q.recovery_target(self.run, "enforce", BASE)

    def waiting_status(self, status_id, kind, waiting):
        return dict(id=status_id, context=q.CONTEXT["enforce"], state="pending", target_url=q.RUNS+"23",
                    creator=dict(id=41898282, login="github-actions[bot]"),
                    description=f"Waiting for {kind} {waiting}")

    def unrelated_status(self, status_id):
        return dict(id=status_id, context="unrelated", state="success")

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
        with patch.dict(self.status, description="Waiting for integration 6"), \
                patch.dict(self.marker, name="qa-waiting-23-1-9-6"):
            self.assertEqual(self.target(), "runs/23/rerun")
        with patch.dict(self.status, description="Waiting for integration not-a-number"):
            self.assertIsNone(self.target())
        for obj, field, bad in [(self.status, "state", "failure"), (self.status, "description", "Waiting for integration 8"),
                                (self.status, "target_url", q.RUNS+"23/jobs/1"), (self.marker, "expired", True),
                                (self.marker, "name", "qa-waiting-23-1-8-7"), (self.pr["head"], "sha", TREE),
                                (self.run, "path", q.PR_QA), (self.run, "event", "push")]:
            with self.subTest(field=field), patch.dict(obj, {field: bad}):
                self.assertIsNone(self.target())
        with patch.dict(self.api, {"actions/runs/23/artifacts?per_page=100": dict(total_count=0, artifacts=[])}):
            self.assertIsNone(self.target())
        with patch.dict(self.pr["base"], sha=TREE):
            self.assertEqual(self.target(), "runs/23/rerun")
            for message in ("Could not read GitHub metadata", "GitHub metadata request timed out"):
                with self.subTest(message=message), patch("pr_build._merge_binding", side_effect=ValueError(message)), \
                        self.assertRaisesRegex(ValueError, "^" + message + "$"):
                    self.target()
        self.writer.return_value = 2
        self.assertIsNone(self.target())

    def test_package_then_integration_stage_recovers_exactly_once(self):
        package = self.package["id"]
        prior = self.waiting_status(100, "package", package)
        self.status["description"] = "Waiting for integration 7"
        self.statuses[:] = [self.status, prior]
        self.marker["name"] = "qa-waiting-23-2-9-7"
        self.writer.return_value = 2
        self.assertEqual(self.target(), "runs/23/rerun")

        self.statuses[:] = [self.status, self.waiting_status(100, "integration", 7)]
        self.assertIsNone(self.target())
        self.statuses[:] = [self.status, prior]
        self.writer.return_value = 3
        self.assertIsNone(self.target())

    def test_integration_recovery_reads_waiting_chain_across_the_status_page_boundary(self):
        package = self.package["id"]
        prior = self.waiting_status(200, "package", package)
        current = dict(self.status, id=300, description="Waiting for integration 7")
        self.marker["name"] = "qa-waiting-23-2-9-7"
        self.writer.return_value = 2
        endpoint = f"commits/{HEAD}/statuses?per_page=100&page=2"
        for position in (100, 101):
            with self.subTest(position=position):
                fillers = [self.unrelated_status(299 - index) for index in range(position - 2)]
                first = [current] + fillers
                second = []
                if position == 100:
                    first.append(prior)
                else:
                    second.append(prior)
                self.statuses[:] = first
                with patch.dict(self.api, {endpoint: second}):
                    self.assertEqual(self.target(), "runs/23/rerun")

    def test_status_history_rejects_inconsistent_or_excessive_pages(self):
        import contract
        rows = [self.unrelated_status(1000 - index) for index in range(101)]
        calls = []

        def api(endpoint):
            calls.append(endpoint)
            if endpoint == f"commits/{HEAD}/statuses?per_page=100":
                return rows[:100]
            if endpoint == f"commits/{HEAD}/statuses?per_page=100&page=2":
                return rows[100:]
            raise AssertionError(endpoint)

        self.assertEqual(len(contract.commit_status_history(github_api=api, head=HEAD)), 101)
        self.assertIn(f"commits/{HEAD}/statuses?per_page=100&page=2", calls)

        duplicate = [dict(rows[99]), rows[99]]
        with self.assertRaisesRegex(ValueError, "Duplicate commit status"):
            contract.commit_status_history(lambda endpoint: duplicate, HEAD)
        malformed = [dict(rows[0], id=None)]
        with self.assertRaisesRegex(ValueError, "Invalid commit status"):
            contract.commit_status_history(lambda endpoint: malformed, HEAD)

        first_reads = 0

        def changed(endpoint):
            nonlocal first_reads
            if endpoint == f"commits/{HEAD}/statuses?per_page=100":
                first_reads += 1
                return [dict(rows[0], state="success" if first_reads == 1 else "pending")] + rows[1:100]
            return rows[100:]

        with self.assertRaisesRegex(ValueError, "Changed commit status history"):
            contract.commit_status_history(changed, HEAD)

        full = [self.unrelated_status(3000 - index) for index in range(1000)]

        def capped(endpoint):
            page = int(endpoint.rsplit("page=", 1)[1]) if "&page=" in endpoint else 1
            return full[(page - 1) * 100:page * 100]

        with self.assertRaisesRegex(ValueError, "Excessive commit status history"):
            contract.commit_status_history(capped, HEAD)

    def test_waiting_marker_parser_ignores_nonstring_and_malformed_names(self):
        import contract
        self.assertIsNone(contract.parse_waiting_marker(None))
        self.assertIsNone(contract.parse_waiting_marker(23))
        self.assertIsNone(contract.parse_waiting_marker("qa-waiting-23-1-9"))
        self.assertIsNone(contract.parse_waiting_marker("qa-waiting-23-1-9-7-extra"))
        self.assertEqual(contract.parse_waiting_marker("qa-waiting-23-1-9-7"),
                         dict(kind="integration", run=23, attempt=1, pr=9, waiting=7))
        self.assertEqual(contract.parse_waiting_marker("qa-package-waiting-23-1-9-7"),
                         dict(kind="package", run=23, attempt=1, pr=9, waiting=7))
        self.assertIsNone(contract.parse_waiting_marker("qa-waiting-23-9-7"))
        self.assertEqual(contract.parse_legacy_waiting_marker("qa-waiting-23-9-7"),
                         dict(kind="integration", run=23, pr=9, waiting=7))
        self.assertIsNone(contract.parse_legacy_waiting_marker("qa-package-waiting-23-9-7"))

    def test_legacy_waiting_recovers_at_the_real_recovery_entrypoint(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=BASE,
                                     GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                     GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", QA_ROLLOUT="enforce"))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        send = self.enterContext(patch.object(q, "gh"))
        self.api["actions/runs/7"] = self.run
        self.marker["name"] = "qa-waiting-23-9-7"
        backing = dict(id=23, path=q.PR_QA, event="workflow_run")
        path.write_bytes(canonical(dict(action="completed", workflow_run=backing)))
        out = io.StringIO()
        with redirect_stdout(out):
            q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")
        self.assertIn("CI 7, attempt 1: runs/23/rerun", out.getvalue())

    def test_legacy_waiting_rejects_reuse_mixed_forged_and_inconsistent_evidence(self):
        self.marker["name"] = "qa-waiting-23-9-7"
        with patch.dict(self.marker, expired=True), self.assertRaisesRegex(q.StaleRecovery, "expired legacy waiting binding"):
            self.target()
        current = dict(self.marker, id=92, name="qa-waiting-23-1-9-7")
        endpoint = "actions/runs/23/artifacts?per_page=100"
        with patch.dict(self.api, {endpoint: dict(total_count=2, artifacts=[self.marker, current])}):
            with self.assertRaisesRegex(ValueError, "Mixed waiting evidence"):
                self.target()
        for name, edit, message in [
            ("base provenance", dict(workflow_run=dict(id=23, head_sha=HEAD)), "Unverifiable legacy waiting evidence"),
            ("digest", dict(digest="md5:" + "2" * 64), "Unverifiable legacy waiting evidence"),
        ]:
            with self.subTest(name), patch.dict(self.marker, edit), self.assertRaisesRegex(ValueError, message):
                self.target()
        with patch.dict(self.waiting_payload_edits, integration=8), \
                self.assertRaisesRegex(ValueError, "Unbound legacy waiting evidence"):
            self.target()
        self.writer.return_value = 2
        with self.assertRaisesRegex(ValueError, "Legacy waiting evidence cannot start a new attempt"):
            self.target()
        self.writer.return_value = 1

    def test_two_stage_entrypoint_success_and_repeat_rejection(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=BASE,
                                     GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                     GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", QA_ROLLOUT="enforce"))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        send = self.enterContext(patch.object(q, "gh"))
        self.api["actions/runs/7"] = self.run
        package = self.package["id"]
        prior = self.waiting_status(100, "package", package)
        self.statuses[:] = [self.status, prior]
        self.marker["name"] = "qa-waiting-23-2-9-7"
        self.writer.return_value = 2
        path.write_bytes(canonical(dict(action="completed", workflow_run=self.run)))
        q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")

        send.reset_mock()
        self.statuses[:] = [self.status, self.waiting_status(100, "integration", 7)]
        q.recover()
        send.assert_not_called()
        self.statuses[:] = [self.status, prior]
        self.writer.return_value = 3
        q.recover()
        send.assert_not_called()

    def test_waiting_rejects_stale_attempt_and_payload(self):
        package = self.package["id"]
        prior = self.waiting_status(100, "package", package)
        self.statuses[:] = [self.status, prior]
        self.writer.return_value = 2
        self.assertIsNone(self.target())  # The attempt-1 artifact name is stale for this attempt-2 status.

        self.marker["name"] = "qa-waiting-23-2-9-7"
        self.waiting_payload_edits["attempt"] = 1
        with self.assertRaisesRegex(ValueError, "Unbound waiting evidence"):
            self.target()

    def test_waiting_artifact_rejects_duplicate_bad_provenance_digest_and_size(self):
        self.assertEqual(self.target(), "runs/23/rerun")
        endpoint = "actions/runs/23/artifacts?per_page=100"
        duplicate = dict(self.marker, id=92)
        with patch.dict(self.api, {endpoint: dict(total_count=2, artifacts=[self.marker, duplicate])}):
            with self.assertRaisesRegex(ValueError, "Duplicate waiting evidence"):
                self.target()

        invalid = [
            ("run provenance", dict(workflow_run=dict(id=24, head_sha=BASE)), "Unverifiable waiting evidence"),
            ("base provenance", dict(workflow_run=dict(id=23, head_sha=HEAD)), "Unverifiable waiting evidence"),
            ("digest prefix", dict(digest="md5:" + "2" * 64), "Unverifiable waiting evidence"),
            ("digest length", dict(digest="sha256:2"), "Unverifiable waiting evidence"),
            ("zero size", dict(size_in_bytes=0), "Unverifiable waiting evidence"),
            ("oversized", dict(size_in_bytes=16385), "Unverifiable waiting evidence"),
            ("changed archive size", dict(size_in_bytes=8), "Changed waiting evidence archive"),
        ]
        for name, edit, message in invalid:
            with self.subTest(name), patch.dict(self.marker, edit), self.assertRaisesRegex(ValueError, message):
                self.target()

        for name, edit in [("run payload", dict(run=24)), ("base payload", dict(base=TREE))]:
            with self.subTest(name), patch.dict(self.waiting_payload_edits, edit), \
                    self.assertRaisesRegex(ValueError, "Unbound waiting evidence"):
                self.target()

    def test_forged_prior_stage_fails_closed(self):
        package = self.package["id"]
        forged = self.waiting_status(100, "package", package)
        forged["creator"] = dict(id=1, login="attacker")
        self.statuses[:] = [self.status, forged]
        self.marker["name"] = "qa-waiting-23-2-9-7"
        self.writer.return_value = 2
        with self.assertRaisesRegex(ValueError, "Unexpected waiting status issuer"):
            self.target()

    def test_stale_backing_qa_base_is_an_explicit_nonretryable_binding(self):
        repo = dict(full_name=q.REPOSITORY)
        self.api["actions/runs/23"] = dict(
            id=23, event="workflow_run", path=q.PR_QA, repository=repo, head_repository=repo,
            head_branch="main", head_sha="d"*40, run_attempt=1, status="completed", conclusion="success")
        with self.assertRaisesRegex(q.StaleRecovery, "stale backing QA binding"):
            self.real_writer(23, BASE)

    def package_target(self):
        return q.package_recovery_target(self.package, "enforce", BASE)

    def package_listing(self, rows):
        endpoint = f"actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        return patch.dict(self.api, {endpoint: dict(workflow_runs=rows)})

    def test_package_waiting_recovery_is_bounded_to_the_current_completed_package(self):
        package = self.package["id"]
        self.status["description"] = f"Waiting for package {package}"
        self.marker["name"] = f"qa-package-waiting-23-1-9-{package}"
        with self.package_listing([self.metadata, self.package]):
            self.assertEqual(self.package_target(), "runs/23/rerun")
            with patch.dict(self.status, description=f"Waiting for package {package - 1}"), \
                    patch.dict(self.marker, name=f"qa-package-waiting-23-1-9-{package - 1}"):
                self.assertEqual(self.package_target(), "runs/23/rerun")
            with patch.dict(self.status, description=f"Waiting for package {package + 1}"), \
                    patch.dict(self.marker, name=f"qa-package-waiting-23-1-9-{package + 1}"):
                self.assertIsNone(self.package_target())

            packaging = dict(path=f"{q.REPOSITORY}/.github/workflows/package.yml@{TREE}",
                             ref="refs/pull/9/merge", sha=TREE)
            fork = dict(self.package, pull_requests=[], referenced_workflows=[packaging])
            with patch.dict(self.package, pull_requests=[], referenced_workflows=[packaging]), \
                    self.package_listing([self.metadata, fork]):
                self.assertEqual(self.package_target(), "runs/23/rerun")

            for obj, field, bad in [
                (self.status, "state", "failure"),
                (self.status, "description", f"Waiting for integration {package}"),
                (self.status, "target_url", q.RUNS+"23/jobs/1"),
                (self.marker, "expired", True),
                (self.marker, "name", f"qa-package-waiting-23-1-8-{package}"),
                (self.pr["head"], "sha", TREE),
                (self.package, "status", "in_progress"),
                (self.package, "conclusion", "failure"),
                (self.package, "conclusion", "cancelled"),
                (self.package, "display_title", "Metadata only"),
                (self.package, "display_title", "Unrelated edit"),
                (self.package, "event", "push"),
            ]:
                with self.subTest(field=field, bad=bad), patch.dict(obj, {field: bad}):
                    self.assertIsNone(self.package_target())

            newer = dict(self.package, id=package + 1)
            with patch.dict(self.api, {f"actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100":
                                       dict(workflow_runs=[self.package, newer])}):
                self.assertIsNone(self.package_target())
            with patch.dict(self.api, {"actions/runs/23/artifacts?per_page=100": dict(total_count=0, artifacts=[])}):
                self.assertIsNone(self.package_target())
            legacy_only = dict(total_count=1, artifacts=[dict(self.marker, name=f"qa-waiting-23-9-{package}")])
            with patch.dict(self.api, {"actions/runs/23/artifacts?per_page=100": legacy_only}):
                self.assertIsNone(self.package_target())
            self.writer.return_value = 2
            self.assertIsNone(self.package_target())
            self.writer.return_value = 1

    def test_package_recovery_reads_pending_status_across_the_status_page_boundary(self):
        package = self.package["id"]
        waiting = dict(self.status, id=300, description=f"Waiting for package {package}")
        self.marker["name"] = f"qa-package-waiting-23-1-9-{package}"
        endpoint = f"commits/{HEAD}/statuses?per_page=100&page=2"
        with self.package_listing([self.metadata, self.package]):
            for position in (100, 101):
                with self.subTest(position=position):
                    fillers = [self.unrelated_status(299 - index) for index in range(position - 1)]
                    first = fillers if position == 101 else fillers + [waiting]
                    second = [waiting] if position == 101 else []
                    self.statuses[:] = first
                    with patch.dict(self.api, {endpoint: second}):
                        self.assertEqual(self.package_target(), "runs/23/rerun")

    def test_package_completion_is_not_a_backing_recovery_trigger(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=BASE,
                                     GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                     GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", QA_ROLLOUT="enforce"))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        send = self.enterContext(patch.object(q, "gh"))
        package = self.package["id"]
        self.status["description"] = f"Waiting for package {package}"
        self.marker["name"] = f"qa-package-waiting-23-1-9-{package}"
        self.api[f"actions/runs/{package}"] = self.package
        endpoint = f"actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        self.api[endpoint] = dict(workflow_runs=[self.metadata, self.package])
        path.write_bytes(canonical(dict(action="completed", workflow_run=self.package)))
        with self.assertRaisesRegex(ValueError, "Unexpected recovery event"):
            q.recover()
        send.assert_not_called()

        # Reverse order is still recovered without using package completion as
        # an immediate second starter: the backing QA completion reads its
        # package-wait artifact after the package has already completed.
        backing = dict(id=23, path=q.PR_QA, event="workflow_run")
        path.write_bytes(canonical(dict(action="completed", workflow_run=backing)))
        q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")

        active_endpoint = f"actions/workflows/agentic_qa_pr.yml/runs?event=workflow_run&head_sha={BASE}&per_page=100"
        fresh = dict(id=24, event="workflow_run", path=q.PR_QA, head_branch="main", head_sha=BASE,
                     repository=dict(full_name=q.REPOSITORY), head_repository=dict(full_name=q.REPOSITORY),
                     status="in_progress", conclusion=None,
                     display_title=f"PR Agentic QA for candidate {package}")
        self.api[active_endpoint] = dict(total_count=1, workflow_runs=[fresh])
        send.reset_mock()
        q.recover()
        send.assert_not_called()

    def test_scheduled_fallback_scans_recent_package_completions(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=BASE,
                                     GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                     GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true", QA_ROLLOUT="enforce"))
        self.enterContext(patch.object(q, "current_main", return_value=BASE))
        send = self.enterContext(patch.object(q, "gh"))
        package = self.package["id"]
        self.status["description"] = f"Waiting for package {package}"
        self.marker["name"] = f"qa-package-waiting-23-1-9-{package}"
        self.api[f"actions/runs/{package}"] = self.package
        current = f"actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        self.api[current] = dict(workflow_runs=[self.metadata, self.package])

        def lookup(endpoint):
            if endpoint.startswith("actions/workflows/colocated_runner_test.yml/runs?event=pull_request&created="):
                return dict(workflow_runs=[])
            if endpoint.startswith("actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&created="):
                return dict(workflow_runs=[self.package])
            return self.api[endpoint]
        self.enterContext(patch.object(q, "github_api", side_effect=lookup))

        source = dict(id=99, path=q.CI, event="schedule")
        path.write_bytes(canonical(dict(action="completed", workflow_run=source)))
        active_endpoint = f"actions/workflows/agentic_qa_pr.yml/runs?event=workflow_run&head_sha={BASE}&per_page=100"
        self.api[active_endpoint] = dict(total_count=0, workflow_runs=[])
        q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")

        fresh = dict(id=24, event="workflow_run", path=q.PR_QA, head_branch="main", head_sha=BASE,
                     repository=dict(full_name=q.REPOSITORY), head_repository=dict(full_name=q.REPOSITORY),
                     status="in_progress", conclusion=None,
                     display_title=f"PR Agentic QA for candidate {package}")
        unrelated = dict(fresh, id=25, display_title="PR Agentic QA for candidate 999")
        self.api[active_endpoint] = dict(total_count=1, workflow_runs=[unrelated])
        send.reset_mock()
        q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")
        self.api[active_endpoint] = dict(total_count=2, workflow_runs=[unrelated, fresh])
        send.reset_mock()
        q.recover()
        send.assert_not_called()
        other_package = dict(fresh, id=26, display_title=f"PR Agentic QA for candidate {self.metadata['id']}")
        self.api[active_endpoint] = dict(total_count=1, workflow_runs=[other_package])
        q.recover()
        send.assert_not_called()
        legacy = dict(fresh, id=27, display_title="PR Agentic QA")
        self.api[active_endpoint] = dict(total_count=1, workflow_runs=[legacy])
        q.recover()
        send.assert_not_called()
        fresh["status"] = "completed"
        fresh["conclusion"] = "cancelled"
        self.api[active_endpoint] = dict(total_count=1, workflow_runs=[fresh])
        q.recover()
        send.assert_called_once_with("-X", "POST", f"repos/{q.REPOSITORY}/actions/runs/23/rerun")

        # Read every inventory page: an older active requested-action
        # evaluation can be hidden behind 100 newer completed rows.
        completed_page = [dict(fresh, id=100 + index, status="completed", conclusion="success")
                          for index in range(100)]
        paged_active = dict(fresh, id=300, status="in_progress", conclusion=None)
        self.api[active_endpoint] = dict(total_count=101, workflow_runs=completed_page)
        self.api[active_endpoint + "&page=2"] = dict(total_count=101, workflow_runs=[paged_active])
        send.reset_mock()
        q.recover()
        send.assert_not_called()

    def test_stale_pr3448_integration_binding_is_not_retried(self):
        head = "e2cf4a297bdb99d586a3cccada56aaf3deb5e9c9"
        old_base = "6bbe0046f654465207e52dabd9950d92a017618c"
        new_base = "6340916c75d096d512bff384e365dc098a3b5963"
        merge = "6a0f02c5d53e30c3f4536f6f246687e859932181"
        integration, qa = 51956711447, 51957615952
        import infra_evidence as ev
        ref = dict(path=ev.PREFIX + merge, ref="refs/pull/3448/merge", sha=merge)
        changes = dict(id=integration, head_sha=head, referenced_workflows=[ref])
        with patch.dict(self.run, changes), \
                patch.dict(self.pr, head=dict(sha=head), base=dict(sha=old_base, ref="main")), \
                patch.dict(self.status, description=f"Waiting for integration {integration}",
                           target_url=q.RUNS + str(qa)), \
                patch.dict(self.marker, name=f"qa-waiting-{qa}-1-3448-{integration}"), \
                patch.dict(self.api, {
                    f"commits/{head}/statuses?per_page=100": [self.status],
                    f"actions/runs/{qa}/artifacts?per_page=100": dict(total_count=1, artifacts=[self.marker]),
                    f"actions/runs/{integration}": self.run,
                    "pulls/3448": self.pr,
                }), patch("pr_build._merge_binding", side_effect=ValueError(
                    "Package workflow revision is unrelated to the current PR base and head")):
            with self.assertRaisesRegex(ValueError, "stale integration merge binding"):
                self.target()

            path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "event.json"
            self.enterContext(patch.dict(os.environ, GITHUB_EVENT_PATH=str(path), GITHUB_SHA=new_base,
                                         GITHUB_REPOSITORY=q.REPOSITORY, GITHUB_EVENT_NAME="workflow_run",
                                         GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true",
                                         QA_ROLLOUT="enforce"))
            self.enterContext(patch.object(q, "current_main", return_value=new_base))
            send = self.enterContext(patch.object(q, "gh"))
            path.write_bytes(canonical(dict(action="completed", workflow_run=self.run)))
            out = io.StringIO()
            with redirect_stdout(out):
                q.recover()
            send.assert_not_called()
            message = out.getvalue()
            self.assertIn("stale integration merge binding", message)
            self.assertIn("update the PR onto current protected main", message)
            self.assertIn("fresh package and integration evidence", message)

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
