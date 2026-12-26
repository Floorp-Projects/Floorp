# SPDX-License-Identifier: MPL-2.0
"""Run and artifact binding tests derived from the PR #3278 preflight."""

import base64
import copy
import json
import unittest
from unittest.mock import patch

import yaml

import pr_build as build


HEAD = "a" * 40
MERGE = "b" * 40


class Candidates(unittest.TestCase):
    def setUp(self):
        base = {"ref": "main", "sha": "c" * 40, "repo": {"id": 1, "full_name": build.REPOSITORY}}
        head = {"ref": "work", "sha": HEAD, "repo": {"id": 2}}
        self.pr = {"number": 9, "state": "open", "base": base, "head": head, "user": {"id": 567}}
        self.run = {
            "id": 42, "run_attempt": 2, "path": build.WORKFLOW, "event": "pull_request",
            "status": "completed", "conclusion": "success", "repository": base["repo"],
            "head_repository": head["repo"], "head_sha": HEAD, "head_branch": "work",
            "pull_requests": [copy.deepcopy(self.pr)], "run_started_at": "2026-12-08T17:00:00Z",
            "referenced_workflows": [
                {"path": f"{build.REPOSITORY}/{build.PACKAGE}@{MERGE}", "sha": MERGE},
            ],
        }
        self.parents = [{"sha": "c" * 40}, {"sha": HEAD}]
        self.main = {"name": "main", "commit": {"sha": "c" * 40}}
        self.comparison = {"status": "diverged", "base_commit": {"sha": "c" * 40},
                           "merge_base_commit": {"sha": "d" * 40}, "behind_by": 1, "ahead_by": 2}
        self.artifacts = [
            {
                "id": 100 + i, "name": f"noraneko-{platform}-installer-pr-42-2-unsigned",
                "expired": False, "size_in_bytes": 999, "created_at": "2026-12-08T17:10:00Z",
                "digest": "sha256:" + str(i) * 64,
                "workflow_run": {"id": 42, "repository_id": 1, "head_repository_id": 2,
                                 "head_branch": "work", "head_sha": HEAD},
            }
            for i, platform in enumerate(("linux-x86_64", "windows-x86_64", "mac-universal"))
        ]
        self.page = {"total_count": 3, "artifacts": self.artifacts}
        self.sources = {
            f"contents/{path}?ref={sha}": (build.ROOT / path).read_bytes()
            for path in (build.WORKFLOW, build.PACKAGE) for sha in (HEAD, MERGE)
        }
        self.sources[f"contents/package.json?ref={HEAD}"] = b'{"version": "12.22.0"}'
        self.lock = {
            "artifacts": [
                {"platform": os, "architecture": arch, "version": "162.0", "buildId": "20261208175451"}
                for os, arch in (("macos", "universal"), ("windows", "x86_64"), ("linux", "x86_64"))
            ]
        }
        mock = patch.object(build, "github_api", self.get)
        mock.start()
        self.addCleanup(mock.stop)

    def get(self, endpoint):
        if endpoint == "branches/main":
            return self.main
        if endpoint == f"compare/{'c' * 40}...{HEAD}?per_page=1":
            return self.comparison
        if endpoint.startswith("contents/"):
            raw = (json.dumps(self.lock).encode() if endpoint == f"contents/floorp-runtime.lock.json?ref={HEAD}"
                   else self.sources[endpoint])
            return {"path": endpoint[9:].split("?")[0], "type": "file", "encoding": "base64",
                    "size": len(raw), "content": base64.b64encode(raw).decode()}
        return {"actions/runs/42": self.run, "pulls/9": self.pr,
                "actions/runs/42/artifacts?per_page=100": self.page,
                f"git/commits/{MERGE}": {"sha": MERGE, "parents": self.parents}}[endpoint]

    def test_uses_exact_pr_head_and_public_runtime_identity(self):
        selected = build.resolve(9, 42)
        self.assertEqual(set(selected), {"linux-x64", "macos-arm64", "windows-x64"})
        self.assertEqual(selected["macos-arm64"], {
            "run": 42, "attempt": 2, "head": HEAD, "target": "macos-arm64", "artifact": 102,
            "digest": "2" * 64, "floorp_version": "12.22.0", "version": "162.0", "build_id": "20261208175451",
        })

    def reject(self, record, changes):
        for key, value in changes.items():
            with self.subTest(key=key), patch.dict(record, {key: value}), self.assertRaises(ValueError):
                build.resolve(9, 42)

    def test_requires_unique_matching_github_pr_association(self):
        self.reject(self.run, {"pull_requests": []})
        self.reject(self.run, {"pull_requests": self.run["pull_requests"] * 2})
        associated = self.run["pull_requests"][0]
        self.reject(associated, {"number": 10})
        self.reject(associated["head"], {"sha": MERGE, "repo": {"id": 3}, "ref": "other"})
        self.reject(associated["base"], {"ref": "release", "repo": {"id": 3}, "sha": MERGE})
        self.reject(self.pr["base"], {"sha": MERGE})
        self.reject(self.parents[0], {"sha": MERGE})

    def behind_main(self):
        # GitHub can keep the common ancestor in both PR records even when
        # the new candidate's merge commit is based on today's main.
        self.pr["base"]["sha"] = "d" * 40
        self.pr["merge_commit_sha"] = MERGE
        self.pr["head"]["repo"] = self.pr["base"]["repo"]
        self.run["head_repository"] = self.pr["head"]["repo"]
        self.run["pull_requests"] = [copy.deepcopy(self.pr)]
        self.run["referenced_workflows"][0]["ref"] = "refs/pull/9/merge"
        for artifact in self.artifacts:
            artifact["workflow_run"]["head_repository_id"] = 1

    def test_behind_main_requires_the_current_merge_and_verified_common_ancestor(self):
        self.behind_main()
        self.assertEqual(build.resolve(9, 42)["linux-x64"]["head"], HEAD)
        self.reject(self.run["referenced_workflows"][0], {"ref": "refs/pull/8/merge", "sha": HEAD})
        self.reject(self.pr, {"merge_commit_sha": "f" * 40})
        self.reject(self.parents[0], {"sha": self.pr["base"]["sha"]})
        self.reject(self.parents[1], {"sha": "e" * 40})
        self.reject(self.comparison, {"status": "ahead", "behind_by": 0, "ahead_by": 0,
                                      "base_commit": {"sha": "f" * 40},
                                      "merge_base_commit": {"sha": "c" * 40}})
        self.reject(self.run["pull_requests"][0]["base"], {"sha": "c" * 40})
        self.reject(self.main, {"name": "other", "commit": None})
        self.reject(self.main["commit"], {"sha": "!"})

    def test_old_merge_is_not_current_just_because_both_pr_records_still_match(self):
        self.main["commit"]["sha"] = "e" * 40
        with self.assertRaises(ValueError):
            build.resolve(9, 42)

    def test_unrelated_merge_revision_is_typed_for_recovery(self):
        self.parents[0]["sha"] = "e" * 40
        with self.assertRaises(build.MergeBindingMismatch):
            build.resolve(9, 42)

    def test_fork_with_lagging_base_needs_verified_current_merge_and_ancestor(self):
        self.run["pull_requests"] = []
        self.run["referenced_workflows"][0]["ref"] = "refs/pull/9/merge"
        self.pr.update(merge_commit_sha=MERGE)
        self.pr["base"]["sha"] = "d" * 40
        self.assertEqual(build.associated_pr(self.run), 9)
        self.assertEqual(build.resolve(9, 42)["linux-x64"]["head"], HEAD)
        for obj, key, value in ((self.pr, "merge_commit_sha", HEAD),
                                (self.comparison, "merge_base_commit", {"sha": HEAD}),
                                (self.parents[0], "sha", self.pr["base"]["sha"])):
            with patch.dict(obj, {key: value}):
                with self.assertRaises(ValueError):
                    build.associated_pr(self.run)
                with self.assertRaises(ValueError):
                    build.resolve(9, 42)

    def test_fork_without_links_requires_github_merge_of_current_base_and_head(self):
        self.assertEqual(build.associated_pr(self.run), 9)
        self.pr["base"]["sha"] = self.parents[0]["sha"]
        self.run["pull_requests"] = []
        package, = self.run["referenced_workflows"]
        package["ref"] = "refs/pull/9/merge"
        self.assertEqual(build.associated_pr(self.run), 9)
        self.assertEqual(build.resolve(9, 42)["windows-x64"]["head"], HEAD)
        for obj, key, value in (
            (self.run, "head_repository", {"id": 1}),
            (self.run, "head_repository", {"id": 3}),
            (self.run, "head_branch", "different"),
            (self.run, "head_sha", MERGE),
            (self.run, "event", "push"),
            (self.run, "path", build.PACKAGE),
            (self.run, "pull_requests", None),
            (package, "ref", "refs/pull/9/head"),
            (package, "ref", "refs/pull/09/merge"),
            (package, "ref", "refs/pull/99/merge"),
            (package, "sha", HEAD),
            (self.parents[0], "sha", MERGE),
            (self.parents[1], "sha", MERGE),
            (self.pr["base"], "sha", "d" * 40),
            (self.pr["head"], "sha", "d" * 40),
        ):
            with self.subTest(key=key, value=value), patch.dict(obj, {key: value}):
                with self.assertRaises(ValueError):
                    build.associated_pr(self.run)
                with self.assertRaises(ValueError):
                    build.resolve(9, 42)

    def test_rejects_changed_head_closed_or_retargeted_pr(self):
        self.reject(self.pr, {"state": "closed", "number": 10})
        self.reject(self.pr["head"], {"sha": MERGE, "repo": None, "ref": "other"})
        self.reject(self.pr["base"], {"ref": "beta"})

    def test_rejects_unrelated_failed_skipped_and_stale_runs(self):
        self.reject(self.run, {"id": 43, "path": build.PACKAGE, "event": "workflow_dispatch",
                               "status": "in_progress", "run_attempt": True, "head_sha": MERGE,
                               "head_repository": {"id": 3}, "repository": {"id": 3}})
        for state in ("skipped", "failure", "cancelled", "timed_out"):
            self.reject(self.run, {"conclusion": state})

    def test_requires_unchanged_trusted_workflows_at_head_and_merge(self):
        self.reject(self.run, {"referenced_workflows": []})
        self.reject(self.run["referenced_workflows"][0], {"path": "other", "sha": "bad"})
        self.reject(self.parents[1], {"sha": MERGE})
        self.reject(self.sources, dict.fromkeys(self.sources, b"changed"))

    def test_trial_workflow_checked_on_head_and_merge_in_either_order(self):
        packaging, = self.run["referenced_workflows"]
        trial = {"path": f"{build.REPOSITORY}/{build.PRODUCT}@{MERGE}", "sha": MERGE}
        product = {f"contents/{build.PRODUCT}?ref={ref}": (build.ROOT / build.PRODUCT).read_bytes()
                   for ref in (HEAD, MERGE)}
        self.sources.update(product)
        for refs in ([packaging, trial], [trial, packaging]):
            self.run["referenced_workflows"] = refs
            build.resolve(9, 42)
            self.reject(self.sources, dict.fromkeys(product, b"changed"))
            self.reject(trial, {"sha": HEAD, "path": "unrelated"})
        for refs in ([trial], [packaging, packaging], [packaging, trial, trial]):
            self.reject(self.run, {"referenced_workflows": refs})

    def test_rejects_missing_duplicate_and_previous_attempt_artifacts(self):
        self.reject(self.page, {"total_count": 4})
        self.reject(self.run, {"run_attempt": 3})
        self.reject(self.artifacts[0], {"id": 101, "created_at": "2026-12-08T16:00:00Z"})
        self.artifacts.append(dict(self.artifacts[0], id=104))
        self.page["total_count"] = 4
        with self.assertRaises(ValueError):
            build.resolve(9, 42)

    def test_rejects_expired_malformed_and_unrelated_artifacts(self):
        self.reject(self.artifacts[0], {"id": True, "expired": True, "size_in_bytes": 0,
                                       "digest": "sha256:bad", "workflow_run": None})
        self.reject(self.artifacts[0]["workflow_run"], {"id": 3, "head_sha": MERGE,
                                                       "repository_id": 4, "head_repository_id": 3})

    def test_package_version_is_required_at_head(self):
        self.reject(self.sources, {f"contents/package.json?ref={HEAD}": b'{"version": "other"}'})

    def test_requires_locked_identity_for_each_target(self):
        self.reject(self.lock["artifacts"][1], {"architecture": "aarch64", "buildId": "bad",
                                                "version": ""})
        self.reject(self.lock, {"artifacts": self.lock["artifacts"] * 2})


class Workflow(unittest.TestCase):
    def test_unprivileged_pr_head_only(self):
        workflow = yaml.load((build.ROOT / build.WORKFLOW).read_bytes(), Loader=yaml.BaseLoader)
        self.assertEqual(workflow["on"], {"pull_request": {
            "branches": ["main"], "types": ["opened", "synchronize", "reopened", "edited"],
        }})
        self.assertEqual(workflow["permissions"], {"contents": "read", "actions": "read"})
        package = workflow["jobs"]["package"]
        self.assertNotIn("secrets", package)
        self.assertEqual(package["uses"], "./" + build.PACKAGE)
        self.assertEqual(package["with"]["skip_signing"], "true")
        self.assertEqual(package["with"]["pr_qa"], "true")
        self.assertEqual(set(package["strategy"]["matrix"]["platform"]),
                         {"Linux-x64", "Windows-x64", "macOS-x64"})
        packaging = yaml.load((build.ROOT / build.PACKAGE).read_bytes(), Loader=yaml.BaseLoader)
        self.assertEqual(packaging["on"]["workflow_call"]["inputs"]["pr_qa"]["default"], "false")
        self.assertNotIn("pr_qa", packaging["on"]["workflow_dispatch"]["inputs"])
        steps = {step.get("id"): step for step in packaging["jobs"]["main"]["steps"]}
        provenance = steps["provenance"]["with"]["script"]
        self.assertIn("floorpRef = context.payload.pull_request.head.sha", provenance)
        self.assertIn('process.env.SKIP_SIGNING !== "true"', provenance)
        self.assertIn("context.eventName !== \"pull_request\"", provenance)
        self.assertIn("-pr-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-unsigned", steps["artifact-contract"]["run"])
        for upload in ("upload-deb", "upload-mar", "publish-unsigned-binary", "publish-unsigned-installer"):
            self.assertIn("!inputs.pr_qa", steps[upload]["if"])
