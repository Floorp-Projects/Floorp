# SPDX-License-Identifier: MPL-2.0
"""Synthetic responses only. No paid reviews or network access."""
import unittest
from unittest.mock import patch

import coderabbit as cr

HEAD = "a" * 40
PULL = cr.API + "/pulls/3312"
BOT = dict(id=136622811, type="Bot", login="coderabbitai[bot]")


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
        self.run["conclusion"] = "skipped"
        self.assertIn("check-incomplete-or-unsuccessful", self.report()["reasons"])

    def test_wrong_issuer_head_association_or_review(self):
        for edit in (dict(app=dict(id=1, slug="coderabbitai")), dict(head_sha="f" * 40),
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

    @patch("coderabbit.github_api")
    def test_every_feed_paginates(self, get):
        def page(path):
            if path == "pulls/3312":
                return dict(number=3312, state="open", head=dict(sha=HEAD), changed_files=71,
                            base=dict(sha="b" * 40, repo=dict(full_name=cr.REPOSITORY)))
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
    def test_truncated_and_repeated_pages_block(self, get):
        for count in (1, 1000):
            get.return_value = dict(total_count=count, check_runs=[])
            with self.assertRaises(ValueError):
                cr.pages("checks", True)
        get.return_value = [dict(id=i) for i in range(1, 101)]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            cr.pages("reviews")
