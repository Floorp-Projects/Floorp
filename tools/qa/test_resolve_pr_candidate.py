# SPDX-License-Identifier: MPL-2.0

import json
import tempfile
import unittest
from pathlib import Path

from resolve_pr_candidate import CandidateError, resolve_candidate, write_manifest


class ResolveCandidateTests(unittest.TestCase):
    def setUp(self):
        self.head = "a" * 40
        self.pr = {
            "number": 3270,
            "state": "open",
            "base": {
                "ref": "main",
                "repo": {"id": 1, "full_name": "Floorp-Projects/Floorp"},
            },
            "head": {
                "ref": "feature",
                "sha": self.head,
                "repo": {"id": 2, "full_name": "contributor/Floorp"},
            },
        }
        self.run = {
            "id": 123,
            "run_attempt": 2,
            "repository": self.pr["base"]["repo"].copy(),
            "head_repository": self.pr["head"]["repo"].copy(),
            "head_branch": "feature",
            "head_sha": self.head,
            "event": "pull_request",
            "path": ".github/workflows/firefox_product_gate.yml",
            "status": "completed",
            "conclusion": "success",
            "pull_requests": [
                {
                    "number": 3270,
                    "base": {
                        "ref": "main",
                        "repo": {"id": 1},
                    },
                    "head": {
                        "ref": "feature",
                        "sha": self.head,
                        "repo": {"id": 2},
                    },
                }
            ],
        }
        self.artifact = {
            "id": 456,
            "name": "product-floorp-123-2",
            "expired": False,
            "size_in_bytes": 42,
            "digest": "sha256:" + "b" * 64,
            "workflow_run": {
                "id": 123,
                "repository_id": 1,
                "head_repository_id": 2,
                "head_branch": "feature",
                "head_sha": self.head,
            },
        }
        self.pages = [{"total_count": 1, "artifacts": [self.artifact]}]

    def resolve(self):
        return resolve_candidate(3270, 123, self.pr, self.run, self.pages)

    def test_accepts_current_fork_head_with_matching_association(self):
        self.assertEqual(
            self.resolve(),
            {
                "schema_version": 1,
                "repository": "Floorp-Projects/Floorp",
                "pr_number": 3270,
                "head_sha": self.head,
                "run_id": 123,
                "run_attempt": 2,
                "target": "linux-x64",
                "artifact": {
                    "id": 456,
                    "name": "product-floorp-123-2",
                    "digest": "sha256:" + "b" * 64,
                },
            },
        )

    def test_rejects_stale_head(self):
        self.pr["head"]["sha"] = "c" * 40
        with self.assertRaisesRegex(CandidateError, "current PR head"):
            self.resolve()

    def test_rejects_run_for_another_head_repository(self):
        self.run["head_repository"]["id"] = 3
        with self.assertRaisesRegex(CandidateError, "current PR head"):
            self.resolve()

    def test_rejects_run_explicitly_associated_with_another_pr(self):
        self.run["pull_requests"] = [{"number": 3271}]
        with self.assertRaisesRegex(CandidateError, "associated"):
            self.resolve()

    def test_rejects_run_without_pr_association(self):
        self.run["pull_requests"] = []
        with self.assertRaisesRegex(CandidateError, "associated"):
            self.resolve()

    def test_rejects_run_associated_with_different_base(self):
        self.run["pull_requests"][0]["base"]["ref"] = "other"
        with self.assertRaisesRegex(CandidateError, "association"):
            self.resolve()

    def test_rejects_unsuccessful_or_unrelated_workflows(self):
        for field, value in (
            ("path", ".github/workflows/unrelated.yml"),
            ("event", "workflow_dispatch"),
            ("status", "in_progress"),
            ("conclusion", "failure"),
            ("run_attempt", True),
        ):
            with self.subTest(field=field):
                original = self.run[field]
                self.run[field] = value
                with self.assertRaises(CandidateError):
                    self.resolve()
                self.run[field] = original

    def test_rejects_closed_pr_or_different_base(self):
        self.pr["state"] = "closed"
        with self.assertRaisesRegex(CandidateError, "open PR"):
            self.resolve()
        self.pr["state"] = "open"
        self.pr["base"]["ref"] = "other"
        with self.assertRaisesRegex(CandidateError, "base"):
            self.resolve()

    def test_rejects_duplicate_candidates_across_pages(self):
        self.pages[0]["total_count"] = 2
        self.pages.append(
            {"total_count": 2, "artifacts": [self.artifact | {"id": 457}]}
        )
        with self.assertRaisesRegex(CandidateError, "one candidate"):
            self.resolve()

    def test_rejects_incomplete_artifact_listing(self):
        self.pages[0]["total_count"] = 2
        with self.assertRaisesRegex(CandidateError, "incomplete"):
            self.resolve()

    def test_rejects_expired_or_previous_attempt_artifact(self):
        self.artifact["expired"] = True
        with self.assertRaisesRegex(CandidateError, "expired"):
            self.resolve()
        self.artifact["expired"] = False
        self.artifact["name"] = "product-floorp-123-1"
        with self.assertRaisesRegex(CandidateError, "one candidate"):
            self.resolve()

    def test_rejects_bad_digest_or_wrong_artifact_run(self):
        self.artifact["digest"] = "sha256:invalid"
        with self.assertRaisesRegex(CandidateError, "digest"):
            self.resolve()
        self.artifact["digest"] = "sha256:" + "b" * 64
        self.artifact["workflow_run"]["id"] = 124
        with self.assertRaisesRegex(CandidateError, "artifact run"):
            self.resolve()

    def test_manifest_creates_output_directory_and_replaces_previous_content(self):
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / "candidate" / "pr-candidate.json"
            write_manifest(output, {"run_id": 1})
            write_manifest(output, {"run_id": 2})
            self.assertEqual(json.loads(output.read_text(encoding="utf-8")), {"run_id": 2})
            self.assertEqual(list(output.parent.iterdir()), [output])


if __name__ == "__main__":
    unittest.main()
