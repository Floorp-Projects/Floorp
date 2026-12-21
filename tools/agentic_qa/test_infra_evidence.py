# SPDX-License-Identifier: MPL-2.0
import unittest
from unittest.mock import Mock, patch

import infra_evidence as evidence
from infra_checks import PROBES

BASE, HEAD, TREE, REV = (x * 40 for x in "abcd")


class Measurement(unittest.TestCase):
    def setUp(self):
        self.report = dict(schema=1, event="pull_request", run=123, attempt=1, base=BASE,
                           head=HEAD, tree=TREE, revision=REV, probes=dict.fromkeys(PROBES, "pass"))
        self.api = Mock(side_effect=[
            dict(sha=REV, tree=dict(sha=TREE), parents=[dict(sha=BASE), dict(sha=HEAD)]),
            dict(sha=HEAD, tree=dict(sha=TREE)),
        ])

    def verify(self, **changes):
        return evidence.validate(dict(self.report, **changes), BASE, HEAD, 123, 1, self.api)

    def test_current(self):
        self.assertEqual(self.verify(), TREE)
        self.assertEqual([c.args[0] for c in self.api.call_args_list],
                         ["git/commits/" + REV, "git/commits/" + HEAD])

    def test_invalid_reports_before_lookup(self):
        good = self.report["probes"]
        for change in (dict(schema=True), dict(attempt=True), dict(run=124), dict(attempt=2),
                       dict(base=HEAD), dict(head=BASE), dict(event="merge_group"), dict(extra=1),
                       dict(revision="/"), dict(tree=""), dict(probes={}), dict(probes=dict(good, extra="pass")),
                       dict(probes=dict(good, receipt="skip")), dict(probes=dict(good, order="fail"))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify(**change)
        self.api.assert_not_called()

    def test_different_checkout(self):
        for parents, tree, candidate in (([HEAD, BASE], TREE, TREE), ([BASE], TREE, TREE),
                                         ([BASE, HEAD], BASE, TREE), ([BASE, HEAD], TREE, HEAD)):
            self.api.side_effect = [dict(sha=REV, tree=dict(sha=tree), parents=[dict(sha=s) for s in parents]),
                                    dict(sha=HEAD, tree=dict(sha=candidate))]
            with self.assertRaises(ValueError):
                self.verify()

    def test_no_fallback_to_older_success(self):
        ref = dict(path=evidence.REPOSITORY + "/.github/workflows/qa_infrastructure.yml@" + REV,
                   ref="refs/pull/7/merge", sha=REV)
        repo = dict(full_name=evidence.REPOSITORY, id=1)
        pr = dict(number=7, state="open", base=dict(sha=BASE, ref="main", repo=repo),
                  head=dict(sha=HEAD, ref="topic", repo=repo))
        row = dict(id=123, run_attempt=1, status="completed", conclusion="success", path=evidence.CI,
                   referenced_workflows=[ref], repository=repo, head_repository=repo, head_sha=HEAD, event="pull_request",
                   head_branch="topic", pull_requests=[pr])
        def select(*rows):
            merge = dict(sha=REV, parents=[dict(sha=BASE), dict(sha=HEAD)])
            with patch.object(evidence, "github_api", return_value=pr), patch(
                    "pr_build.github_api", return_value=merge):
                return evidence.select(dict(total_count=len(rows), workflow_runs=list(rows)), 7, BASE, HEAD)
        self.assertEqual(select(row), (123, 1, REV))
        for status in ("queued", "pending", "in_progress"):
            pending = dict(row, status=status, conclusion=None)
            listings = [dict(total_count=1, workflow_runs=[item]) for item in (pending, row)]
            merge = dict(sha=REV, parents=[dict(sha=BASE), dict(sha=HEAD)])
            with patch.object(evidence, "github_api", side_effect=[listings[0], pr, listings[1], pr]) as api, \
                    patch("pr_build.github_api", return_value=merge) as metadata, \
                    patch.object(evidence.time, "sleep") as sleep:
                self.assertEqual(evidence.await_run("endpoint", 7, BASE, HEAD), (123, 1, REV))
                sleep.assert_called_once_with(30)
                calls = api.call_args_list + metadata.call_args_list
                self.assertEqual(len(calls), 6)
                deadlines = {call.kwargs["deadline"] for call in calls}
                self.assertEqual(len(deadlines), 1)
                self.assertNotIn(None, deadlines)
            with self.assertRaises(ValueError):
                select(pending)
        other = dict(row, id=125, pull_requests=[dict(pr, number=8)],
                     referenced_workflows=[dict(ref, ref="refs/pull/8/merge")])
        self.assertEqual(select(other, row), (123, 1, REV))
        with self.assertRaises(ValueError):
            select(other, dict(row, id=124, conclusion="failure"), row)
        with self.assertRaises(ValueError):
            select(other)

        for change in (dict(status="queued"), dict(conclusion="failure"), dict(path="other"),
                       dict(head_sha=BASE), dict(pull_requests=[]), dict(run_attempt=True),
                       dict(referenced_workflows=[]), dict(referenced_workflows=[ref, ref]),
                       dict(referenced_workflows=[dict(ref, sha=HEAD)]),
                       dict(referenced_workflows=[dict(ref, ref="refs/pull/8/merge")]),
                       dict(event="push"), dict(head_repository=dict(full_name="fork", id=2))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                select(dict(row, id=124, **change), row)

    def test_live_fork_requires_exact_repository_and_merge(self):
        repo = dict(full_name=evidence.REPOSITORY, id=1)
        fork = dict(full_name="contributor/Floorp", id=2)
        pr = dict(number=7, state="open", base=dict(sha=BASE, ref="main", repo=repo),
                  head=dict(sha=HEAD, ref="topic", repo=fork))
        ref = dict(path=evidence.REPOSITORY + "/.github/workflows/qa_infrastructure.yml@" + REV,
                   ref="refs/pull/7/merge", sha=REV)
        row = dict(id=123, run_attempt=1, status="completed", conclusion="success", path=evidence.CI,
                   referenced_workflows=[ref], repository=repo, head_repository=fork, head_sha=HEAD,
                   event="pull_request", head_branch="topic", pull_requests=[])
        def select(**changes):
            listing = dict(total_count=1, workflow_runs=[dict(row, **changes)])
            return evidence.select(listing, 7, BASE, HEAD)
        merge = dict(sha=REV, parents=[dict(sha=BASE), dict(sha=HEAD)])
        with patch.object(evidence, "github_api", return_value=pr), patch(
                "pr_build.github_api", return_value=merge):
            self.assertEqual(select(), (123, 1, REV))
            other = dict(row, id=124, head_repository=dict(id=3),
                         referenced_workflows=[dict(ref, ref="refs/pull/8/merge")])
            self.assertEqual(evidence.select(dict(total_count=2, workflow_runs=[other, row]),
                                             7, BASE, HEAD), (123, 1, REV))
            self.assertEqual(select(pull_requests=[pr]), (123, 1, REV))
            for bad in (dict(head_repository=dict(id=3)), dict(head_branch="different"),
                        dict(pull_requests=[dict(pr, number=8)]), dict(pull_requests=[pr, pr])):
                with self.assertRaises(ValueError):
                    select(**bad)
            merge["parents"].reverse()
            with self.assertRaises(ValueError):
                select()

    def test_paginated_inventory_rejects_incomplete_or_changing_pages(self):
        first = dict(total_count=101, workflow_runs=[dict(id=i) for i in range(101, 1, -1)])
        last = dict(total_count=101, workflow_runs=[dict(id=1)])
        with patch.object(evidence, "github_api", side_effect=[first, last]) as api:
            rows = evidence.inventory("runs?per_page=100", deadline=720)["workflow_runs"]
            self.assertEqual([c.kwargs["deadline"] for c in api.call_args_list], [720, 720])
            self.assertEqual([r["id"] for r in rows], list(range(101, 0, -1)))
            self.assertEqual(api.call_args.args, ("runs?per_page=100&page=2",))
        for bad in (dict(last, total_count=102), dict(last, workflow_runs=[]),
                    dict(last, workflow_runs=[dict(id=2)])):
            with patch.object(evidence, "github_api", side_effect=[first, bad]), self.assertRaises(ValueError):
                evidence.inventory("runs?per_page=100")

    def test_metadata_calls_consume_a_single_deadline(self):
        with patch("pr_build.subprocess.run") as run, patch.object(
                evidence.time, "monotonic", side_effect=[1, 718.5, 720]):
            run.return_value.stdout = b"{}"
            evidence.github_api("first", deadline=720)
            evidence.github_api("last", deadline=720)
            with self.assertRaisesRegex(ValueError, "timed out"):
                evidence.github_api("expired", deadline=720)
            evidence.github_api("ordinary")
            self.assertEqual([call.kwargs["timeout"] for call in run.call_args_list], [60, 1.5, 60])

    def test_wait_only_for_same_pending_attempt(self):
        identity = (123, 1, REV)
        first = identity, "in_progress"
        for last, elapsed, error in (
            ((identity, "completed"), 2, None),
            (((123, 2, REV), "completed"), 2, "Infrastructure run replaced"),
            (((123, 2, REV), "completed"), 721, "Infrastructure run replaced"),
            (((124, 1, REV), "completed"), 2, "Infrastructure run replaced"),
            (((123, 1, HEAD), "completed"), 2, "Infrastructure run replaced"),
            (first, 721, "Infrastructure wait timed out"),
            ((identity, "completed"), 721, "Infrastructure wait timed out"),
        ):
            with patch.object(evidence, "inventory"), patch.object(evidence.time, "sleep") as sleep, \
                    patch.object(evidence.time, "monotonic", side_effect=[0, 1, elapsed]), \
                    patch.object(evidence, "select", side_effect=[first, last]):
                if error is None:
                    self.assertEqual(evidence.await_run("endpoint", 7, BASE, HEAD), identity)
                else:
                    with self.assertRaisesRegex(ValueError, error):
                        evidence.await_run("endpoint", 7, BASE, HEAD)
                sleep.assert_called_once_with(30)

    def test_collect_rechecks_run_and_workflow_after_download(self):
        captured = (123, 1, REV)
        changed = "Infrastructure run changed"
        for first, last, error in (
            (captured, captured, None),
            (captured, (123, 2, REV), changed),
            (captured, (124, 1, REV), changed),
            (captured, (123, 1, HEAD), changed),
            ((123, 1, HEAD), (123, 1, HEAD), "Wrong measurement workflow revision"),
        ):
            pages = [dict(total_count=101, artifacts=[dict(id=i) for i in range(1, 101)]),
                     dict(total_count=101, artifacts=[dict(id=777)])]
            with self.subTest(first=first, last=last), patch.object(evidence, "inventory"), \
                    patch.object(evidence, "select", side_effect=[first, last]) as select, \
                    patch.object(evidence, "github_api", side_effect=pages), \
                    patch.object(evidence, "artifact", return_value=777) as artifact, \
                    patch.object(evidence, "read_json", return_value=self.report), \
                    patch.object(evidence, "validate", return_value=TREE):
                if error is None:
                    self.assertEqual(evidence.collect(7, BASE, HEAD),
                                     dict(run=123, attempt=1, artifact=777, tree=TREE))
                else:
                    with self.assertRaisesRegex(ValueError, error):
                        evidence.collect(7, BASE, HEAD)
                self.assertEqual(select.call_count, 2 if first == captured else 1)
                self.assertEqual([a["id"] for a in artifact.call_args.args[0]], [*range(1, 101), 777])
