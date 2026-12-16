# SPDX-License-Identifier: MPL-2.0
"""Synthetic responses only. No paid reviews or network access."""
import unittest
from unittest.mock import patch

import coderabbit as cr
import controller

HEAD = "a" * 40
PULL = cr.API + "/pulls/3312"
AUDIT_RUN = "CodeRabbit / synthetic-check-identity"
BOT = dict(id=136622811, type="Bot", login="coderabbitai[bot]")
PR = dict(number=3312, state="open", head=dict(sha=HEAD), changed_files=71,
          base=dict(sha="b" * 40, repo=dict(full_name=cr.REPOSITORY)))


class CodeRabbit(unittest.TestCase):
    def setUp(self):
        self.run = dict(id=152626555020, app=dict(id=347564, slug="coderabbitai"),
                        head_sha=HEAD, name="CodeRabbit", status="completed", conclusion="success",
                        pull_requests=[dict(url=PULL, number=3312, head=dict(sha=HEAD))])
        self.review = dict(id=6353821786, user=BOT, commit_id=HEAD, pull_request_url=PULL,
                           submitted_at="2026-12-15T00:00:00Z", state="COMMENTED")
        self.data = dict(pr=3312, head=HEAD, files=71, base="b" * 40, checks=[self.run],
                         statuses=[], reviews=[self.review], comments=[], inline=[])

    def report(self, **changes):
        args = dict(pr=3312, head=HEAD, check_id=152626555020, review_id=6353821786,
                    case_digest="c" * 64)
        result = cr.assess(self.data, **(args | changes))
        self.assertEqual(result["result"], "incomplete")
        return result

    def test_generic_success_partial_coverage_and_zero_findings_never_grant_approval(self):
        self.data["comments"] = [dict(id=1, user=BOT, issue_url=cr.API + "/issues/3312",
                                      updated_at="t", body="<!-- walkthrough_start --> 41/71 QA passed")]
        self.review["body"] = "Files selected for processing: 41</summary>"
        report = self.report()
        self.assertIn("partial-review", report["reasons"])
        self.assertEqual(report["reported_files"], 41)
        self.assertIn("missing-dedicated-check", report["reasons"])
        self.assertEqual(report["walkthroughs"][0]["id"], 1)
        self.run["name"] = cr.AUDIT
        self.assertIn("unverified-case-digest", self.report()["reasons"])
        self.assertIn("missing-dedicated-check", self.report()["reasons"])
        self.run["conclusion"] = "skipped"
        self.assertIn("check-incomplete-or-unsuccessful", self.report()["reasons"])

    def test_wrong_issuer_head_association_or_review(self):
        self.run["name"] = cr.AUDIT
        link = self.run["pull_requests"][0]
        for edit in (dict(app=dict(id=1, slug="coderabbitai")), dict(head_sha="f" * 40),
                     dict(pull_requests=[dict(link, number=3313)]),
                     dict(pull_requests=[dict(link, url=PULL.replace("Floorp-Projects", "other"))]),
                     dict(pull_requests=[dict(link, head=dict(sha="f" * 40))]),
                     dict(app=dict(id=347564, slug="other")), dict(pull_requests=[])):
            with patch.dict(self.run, edit):
                self.assertFalse(self.report()["checks"])
        for edit in (dict(commit_id="d" * 40), dict(user=dict(BOT, id=2)), dict(pull_request_url=PULL+"1")):
            with patch.dict(self.review, edit):
                self.assertFalse(self.report()["reviews"])
        for wrong in (dict(head="b" * 40), dict(pr=1), dict(check_id=True), dict(case_digest="")):
            with self.assertRaises(ValueError):
                self.report(**wrong)

    def test_attempt_and_case_revision_are_distinct(self):
        inline = dict(id=1, user=BOT, pull_request_review_id=6353821786,
                      original_commit_id=HEAD, pull_request_url=PULL)
        self.data["inline"] = [inline, dict(inline, id=2, pull_request_review_id=7)]
        self.data["statuses"] = [dict(id=4, creator=BOT, url=f"{cr.API}/statuses/{HEAD}", state="success")]
        self.data["checks"].insert(0, dict(self.run, id=88, status="queued", conclusion=None))
        self.data["reviews"].append(dict(self.review, id=77))
        result = self.report()
        self.assertEqual(result["inline"], [1])
        self.assertEqual(result["statuses"], [4])
        for reason in ("different-latest-check", "different-latest-review", "findings-present"):
            self.assertIn(reason, result["reasons"])
        for edit in (dict(review_id=77), dict(check_id=88), dict(case_digest="e" * 64)):
            self.assertNotEqual(result["binding"], self.report(**edit)["binding"])

    def test_success_with_self_reported_scope_and_case_revision_is_not_proof(self):
        self.run["name"] = AUDIT_RUN
        self.review["body"] = "Files selected for processing: 71</summary> All clear " + "c" * 64
        self.data["checks"].insert(0, dict(self.run, id=152626555021, name="CodeRabbit"))
        for revision in ("c" * 64, "d" * 64):
            reasons = self.report(case_digest=revision)["reasons"]
            self.assertIn("unverified-check-identity", reasons)
            self.assertNotIn("different-latest-check", reasons)
            self.assertNotIn("multiple-check-attempts", reasons)
            for reason in ("unverified-case-digest", "unverified-full-coverage", "unverified-attempt-link"):
                self.assertIn(reason, reasons)

    def test_observed_trial_identity_never_proves_policy_or_coverage(self):
        link = self.run["pull_requests"][0]
        link["head"]["repo"] = dict(url=cr.API)
        link["base"] = dict(repo=dict(url=cr.API))
        self.run.update(name=cr.TRIAL_NAME, external_id="coderabbit-configuration-v1:" + "a" * 64,
                        check_suite=dict(id=134417454732),
                        output=dict(title=cr.AUDIT, annotations_count=0))
        with patch.dict(link, number=4001, url=f"{cr.API}/pulls/4001"):
            self.assertTrue(cr.trial_check(self.run, 4001, HEAD))
            self.assertFalse(cr.trial_check(self.run, 3312, HEAD))
        for conclusion in ("success", "failure", "action_required", "skipped"):
            with patch.dict(self.run, conclusion=conclusion):
                report = self.report()
                self.assertEqual(report["trial_checks"], [self.run["id"]])
                self.assertNotIn("missing-dedicated-check", report["reasons"])
                self.assertIn("unverified-policy-revision", report["reasons"])
                self.assertIn("unverified-full-coverage", report["reasons"])
        for change in (dict(name="CodeRabbit"), dict(external_id="other"), dict(output={}),
                       dict(external_id=None), dict(external_id="coderabbit-configuration-v1:" + "a" * 63),
                       dict(app=dict(id=1, slug="coderabbitai")), dict(check_suite=None)):
            with patch.dict(self.run, change):
                self.assertFalse(self.report()["trial_checks"])
        for side in ("base", "head"):
            with patch.dict(link[side], repo=dict(url=cr.API + "-other")):
                self.assertFalse(self.report()["trial_checks"])

    def test_external_id_changes_on_new_head_without_proving_case_revision(self):
        link = self.run["pull_requests"][0]
        repo = dict(url=cr.API)
        link["base"] = dict(repo=repo)
        self.run.update(name=cr.TRIAL_NAME, output=dict(title=cr.AUDIT), check_suite=dict(id=134437348961))
        for head, suffix in (("a" * 40, "1" * 64), ("b" * 40, "2" * 64)):
            link["head"] = dict(sha=head, repo=repo)
            self.run.update(head_sha=head, external_id="coderabbit-configuration-v1:" + suffix)
            self.data["head"] = head
            report = self.report(head=head)
            self.assertEqual(report["trial_checks"], [self.run["id"]])
            self.assertEqual(report["checks"][0]["external_id"], self.run["external_id"])
            self.assertIn("unverified-case-digest", report["reasons"])

    def test_dedicated_retry_after_success_blocks_both_attempts(self):
        self.run["name"] = AUDIT_RUN
        retry = dict(self.run, id=152626555021)
        self.data["checks"].insert(0, retry)
        for conclusion in (None, "failure", "neutral", "action_required", "cancelled", "timed_out", "skipped"):
            with self.subTest(conclusion=conclusion):
                retry.update(status="in_progress" if conclusion is None else "completed", conclusion=conclusion)
                self.assertIn("different-latest-check", self.report()["reasons"])
                reasons = self.report(check_id=retry["id"])["reasons"]
                self.assertIn("multiple-check-attempts", reasons)
                self.assertIn("check-incomplete-or-unsuccessful", reasons)
        self.data["checks"].reverse()
        self.assertIn("multiple-check-attempts", self.report()["reasons"])

    def test_walkthrough_only_and_changes_requested(self):
        self.data["checks"] = []
        self.data["comments"] = [dict(id=1, user=BOT, issue_url=cr.API + "/issues/3312",
                                      updated_at="t", body="<!-- walkthrough_start --> " + cr.AUDIT + " Passed")]
        self.review["state"] = "CHANGES_REQUESTED"
        report = self.report()
        self.assertEqual(report["walkthroughs"][0]["id"], 1)
        self.assertIn("missing-dedicated-check", report["reasons"])
        self.assertIn("findings-present", report["reasons"])

    def test_listing_without_attempt_does_not_select_a_success(self):
        for checks in ([], [self.run]):
            self.data["checks"] = checks
            report = self.report(check_id=None, review_id=None)
            self.assertIsNone(report["check_id"])
            self.assertIn("check-incomplete-or-unsuccessful", report["reasons"])
        with self.assertRaises(ValueError):
            self.report(check_id=None)

    def test_walkthrough_selection_cannot_replace_a_missing_review(self):
        self.data["reviews"] = []
        body = f"<!-- walkthrough_start --> Last reviewed commit: {HEAD}\nFiles selected for processing: 4</summary>"
        self.data["comments"] = [dict(id=1, user=BOT, issue_url=cr.API + "/issues/3312", updated_at="t", body=body)]
        report = self.report(review_id=None)
        self.assertEqual(report["walkthroughs"][0]["reported_files"], 4)
        self.assertIsNone(report["reported_files"])
        self.assertIn("partial-review", report["reasons"])
        self.assertIn("missing-current-review", report["reasons"])
        self.data["comments"][0]["body"] = body.replace(HEAD, "f" * 40)
        stale = self.report(review_id=None)
        self.assertIsNone(stale["walkthroughs"][0]["reported_files"])
        self.assertNotIn("partial-review", stale["reasons"])

    @patch.object(controller.os, "environ", {"AGENTIC_QA_PR_AUDITOR": "coderabbit"})
    @patch("controller.devin.verify_review")
    def test_controller_refuses_unverified_contract_without_fallback(self, legacy):
        with self.assertRaisesRegex(ValueError, "Incomplete CodeRabbit"):
            controller.verify_pr_audit(3312, HEAD)
        legacy.assert_not_called()

    @patch("coderabbit.github_api")
    def test_every_feed_paginates(self, get):
        def page(path):
            if path == "pulls/3312":
                return PR
            rows = [dict(id=i) for i in range(1, 101)] if path.endswith("&page=1") else [dict(id=101)]
            if "check-runs" in path:
                self.assertIn("filter=all", path)
                return dict(total_count=101, check_runs=rows)
            return rows
        get.side_effect = page
        data = cr.collect(3312, HEAD)
        self.assertEqual(get.call_count, 12)
        for name in ("checks", "statuses", "reviews", "inline", "comments"):
            self.assertEqual(data[name][-1]["id"], 101)
        get.side_effect = [page("pulls/3312"), dict(total_count=0, check_runs=[]), [], [], [], [],
                           dict(page("pulls/3312"), head=dict(sha="b" * 40))]
        with self.assertRaisesRegex(ValueError, "PR changed"):
            cr.collect(3312, HEAD)

    @patch("coderabbit.github_api")
    def test_collect_dedicated_attempt_and_recheck(self, get):
        self.run.update(name=AUDIT_RUN, check_suite=dict(id=888), external_id="attempt-one",
                        details_url="https://example.org/details?view=one",
                        html_url="https://github.com/Floorp-Projects/Floorp/runs/152626555020",
                        started_at="2026-12-15T00:00:00Z", completed_at="2026-12-15T00:01:00Z",
                        output=dict(title="Floorp Agentic QA Audit", summary="Summary",
                                    text="[Notes](https://example.org/details?view=one)",
                                    annotations_count=101))
        annotations = [dict(path="_qa/cases.yaml", start_line=i, end_line=i,
                            annotation_level="notice", message=f"Observation {i}") for i in range(1, 102)]
        endpoint = "check-runs/152626555020/annotations?per_page=100&page="
        listing = f"commits/{HEAD}/check-runs?filter=all&per_page=100&page=1"
        responses = {
            "pulls/3312": PR,
            listing: dict(total_count=1, check_runs=[self.run]),
            "pulls/3312/reviews?per_page=100&page=1": [self.review],
            endpoint + "1": annotations[:100],
            endpoint + "2": annotations[100:],
        }
        get.side_effect = lambda path: responses.get(path, [])
        self.data = cr.collect(3312, HEAD)
        report = self.report()
        self.assertIn("findings-present", report["reasons"])
        run, = report["checks"]
        for key in ("name", "id", "app", "head_sha", "pull_requests", "check_suite", "status", "conclusion",
                    "external_id", "started_at", "completed_at", "html_url"):
            self.assertEqual(run[key], self.run[key])
        for key in ("title", "summary", "annotations_count"):
            self.assertEqual(run["output"][key], self.run["output"][key])
        self.assertEqual(run["output"]["text"], "[Notes](https://example.org/details)")
        self.assertEqual(run["details_url"], "https://example.org/details")
        self.assertEqual(run["annotations"], annotations)
        cr.recheck(self.data)
        responses[listing] = dict(total_count=2, check_runs=[dict(self.run, id=152626555021), self.run])
        with self.assertRaises(ValueError):
            cr.recheck(self.data)

    @patch("coderabbit.github_api")
    def test_annotation_count_and_shape_are_required(self, get):
        get.side_effect = [PR, dict(total_count=1, check_runs=[self.run]), [], [], [], [], PR]
        with self.assertRaisesRegex(ValueError, "Missing annotation count"):
            cr.collect(3312, HEAD)
        get.side_effect = None
        for batch in ([], [None], [dict(path="_qa/cases.yaml")]):
            with self.subTest(batch=batch), self.assertRaises(ValueError):
                get.return_value = batch
                cr.pages("check-runs/123/annotations", annotations=1)

    @patch("coderabbit.github_api")
    def test_truncated_and_repeated_pages_block(self, get):
        for count in (1, 1000):
            get.return_value = dict(total_count=count, check_runs=[])
            with self.assertRaises(ValueError):
                cr.pages("checks", True)
        get.return_value = [dict(id=i) for i in range(1, 101)]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            cr.pages("reviews")
        get.side_effect = [dict(total_count=101, check_runs=[dict(id=i) for i in range(1, 101)]),
                           dict(total_count=100, check_runs=[])]
        with self.assertRaises(ValueError):
            cr.pages("checks", True)
