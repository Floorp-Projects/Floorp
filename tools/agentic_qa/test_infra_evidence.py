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
        repo = dict(full_name=evidence.REPOSITORY)
        row = dict(id=123, run_attempt=1, status="completed", conclusion="success", path=evidence.CI,
                   referenced_workflows=[ref], repository=repo, head_repository=repo, head_sha=HEAD, event="pull_request",
                   pull_requests=[dict(number=7, base=dict(sha=BASE, ref="main"), head=dict(sha=HEAD))])
        def select(*rows):
            return evidence.select(dict(total_count=len(rows), workflow_runs=list(rows)), 7, BASE, HEAD)
        self.assertEqual(select(row), (123, 1, REV))
        for change in (dict(status="queued"), dict(conclusion="failure"), dict(path="other"),
                       dict(head_sha=BASE), dict(pull_requests=[]), dict(run_attempt=True),
                       dict(referenced_workflows=[]), dict(referenced_workflows=[ref, ref]),
                       dict(referenced_workflows=[dict(ref, sha=HEAD)]),
                       dict(referenced_workflows=[dict(ref, ref="refs/pull/8/merge")]),
                       dict(event="push"), dict(head_repository=dict(full_name="fork"))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                select(dict(row, id=124, **change), row)

    def test_wait_only_for_same_pending_attempt(self):
        identity = (123, 1, REV)
        first = identity, "in_progress"
        for last, success in (((identity, "completed"), True), (((123, 2, REV), "completed"), False),
                              (first, False)):
            with patch.object(evidence, "github_api"), patch.object(evidence.time, "sleep") as sleep, \
                    patch.object(evidence.time, "monotonic", side_effect=[0, 1, 2 if success else 721]), \
                    patch.object(evidence, "select", side_effect=[first, last]):
                if success:
                    self.assertEqual(evidence.await_run("endpoint", 7, BASE, HEAD), identity)
                else:
                    with self.assertRaises(ValueError):
                        evidence.await_run("endpoint", 7, BASE, HEAD)
                sleep.assert_called_once_with(30)

    def test_collect_rechecks_run_and_workflow_after_download(self):
        captured = (123, 1, REV)
        for first, last, success in ((captured, captured, True), (captured, (123, 2, REV), False),
                                     ((123, 1, HEAD), (123, 1, HEAD), False)):
            with self.subTest(first=first, last=last), patch.object(evidence, "select", side_effect=[first, last]), \
                    patch.object(evidence, "github_api", return_value=dict(total_count=1, artifacts=[{}])), \
                    patch.object(evidence, "artifact", return_value=777), \
                    patch.object(evidence, "read_json", return_value=self.report), \
                    patch.object(evidence, "validate", return_value=TREE):
                if success:
                    self.assertEqual(evidence.collect(7, BASE, HEAD),
                                     dict(run=123, attempt=1, artifact=777, tree=TREE))
                else:
                    with self.assertRaises(ValueError):
                        evidence.collect(7, BASE, HEAD)
