# SPDX-License-Identifier: MPL-2.0
"""Stable handoff tests. The production validator itself has Deno integration tests."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import stable


class Stable(unittest.TestCase):
    head = "a" * 40
    build = "20261208175451"
    bundle = dict(name=stable.BUNDLE, id=10, digest="sha256:" + "a" * 64)

    def setUp(self):
        self.source = dict(id=42, head_sha=self.head, run_attempt=2, head_branch="main",
                           repository=dict(full_name=stable.REPOSITORY, id=51), head_repository=dict(id=51),
                           path=".github/workflows/package_and_publish_release.yml",
                           event="workflow_dispatch", run_started_at="2026-12-10T00:00:00Z")
        self.artifacts = {}
        self.release = dict(tag_name="v1.0.0", draft=False, prerelease=False,
                            target_commitish="b" * 40, assets=[])
        self.manifest = dict(
            floorp=dict(head_sha=self.head, repository=stable.REPOSITORY,
                        workflow_run_id=42, release_tag="v1.1.0"),
            runtime=dict(expected_build_id=self.build), schema_version=2,
            version="162.0", channel="release", noraneko_version="1.1.0",
            mode="production", targets=[], release_files={},
        )
        self.hashes = {}
        for target, (key, arch) in stable.TARGETS.items():
            name = stable.PACKAGES[target]
            if key not in self.manifest["release_files"]:
                artifact = len(self.hashes) + 1
                digest = "sha256:" + str(artifact) * 64
                self.hashes[name] = str(artifact + 1) * 64
                self.manifest["release_files"][key] = dict(name=name, size=42)
                self.release["assets"].append(dict(
                    id=artifact, state="uploaded", name=name, size=42, digest=digest))
                self.manifest["targets"].append(dict(
                    target_key=key, native_verifications=[],
                    floorp_package=dict(artifact_id=artifact, artifact_digest=digest, unsigned=False)))
                self.artifacts[artifact] = self.artifact(artifact, name, digest)
            record = next(t for t in self.manifest["targets"] if t["target_key"] == key)
            record["native_verifications"].append(dict(
                native_arch=arch, app_build_id=self.build, platform_build_id=self.build,
                build_id2="01a258ff-b5f3-740c-9d96-6d409e42837b"))
        self.artifacts[10] = self.artifact(**self.bundle)
        self.previous = dict(
            self.manifest, noraneko_version="1.0.0",
            floorp=dict(self.manifest["floorp"], release_tag="v1.0.0", head_sha="b" * 40))
        self.release["assets"].append(dict(id=100, state="uploaded", name=stable.MANIFEST,
                                          size=65536, digest="sha256:" + "f" * 64))
        self.enterContext(patch("stable.github_api", side_effect=self.github))
        self.enterContext(patch("stable.download", side_effect=self.download))
        self.enterContext(patch("stable.subprocess.check_output", side_effect=self.validate))

    def artifact(self, id, name, digest):
        return dict(id=id, name=name, digest=digest, expired=False, size_in_bytes=400,
                    workflow_run=dict(id=42, head_sha=self.head, head_branch="main",
                                      repository_id=51, head_repository_id=51),
                    created_at="2026-12-10T01:00:00Z")

    def github(self, endpoint):
        if endpoint.startswith("actions/artifacts/"):
            return self.artifacts[int(endpoint.split("/")[-1])]
        if endpoint == "releases/latest":
            return self.release
        if endpoint == "releases/tags/v1.0.0":
            return dict(self.release, tag_name="v1.0.0")
        self.assertEqual(endpoint, "actions/runs/42")
        return self.source

    def download(self, endpoint, path, digest, limit):
        if endpoint == "releases/assets/100":
            path.write_bytes(json.dumps(self.previous).encode())
            return
        self.assertEqual(endpoint, "actions/artifacts/10/zip")
        self.assertEqual(digest, "a" * 64)
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr(stable.MANIFEST, json.dumps(self.manifest))
            archive.writestr("hashes.txt", "".join(f"{h}  {n}\n" for n, h in self.hashes.items()))
            for i in range(14):
                archive.writestr(f"asset-{i}", b"fixture")

    def validate(self, args, timeout):
        self.assertIn("tools/src/release_provenance.ts", args)
        self.assertIn("--production", args)
        return (Path(args[-1]) / stable.MANIFEST).read_bytes()

    def resolve(self):
        return stable.resolve(self.bundle, self.head, 42, 2)

    def test_uses_original_installer_artifact_and_hash_of_published_bytes(self):
        builds = self.resolve()
        self.assertEqual(builds.keys(), stable.TARGETS.keys())
        self.assertEqual(builds["macos-x64"]["artifact"], builds["macos-arm64"]["artifact"])
        self.assertEqual(builds["linux-x64"]["digest"], "1" * 64)
        self.assertEqual(builds["linux-x64"]["sha256"], "2" * 64)
        self.assertEqual(builds["linux-x64"]["build_id2"], "01a258ff-b5f3-740c-9d96-6d409e42837b")
        self.assertEqual(builds["linux-x64"]["previous"], stable.previous("v1.0.0")["linux-x64"])
        for build in builds.values():
            self.assertEqual(build["floorp_version"], "1.1.0")
            self.assertEqual(build["previous"]["floorp_version"], "1.0.0")
            self.assertEqual(build["version"], build["previous"]["version"])

    def test_pinned_trial_does_not_follow_latest_release(self):
        self.release["tag_name"] = "v1.1.0"
        self.assertEqual(stable.previous("v1.0.0")["linux-x64"]["floorp_version"], "1.0.0")
        with self.assertRaisesRegex(ValueError, "provenance mismatch"):
            stable.previous()

    def test_reject_stale_attempt_and_changed_github_metadata(self):
        builds = self.resolve()
        for obj, changed in [
            (self.source, dict(run_attempt=3)), (self.source, dict(head_branch="feature")),
            (self.artifacts[10], dict(expired=True)), (self.artifacts[10], dict(name="validation")),
            (self.artifacts[1], dict(created_at="2026-12-09T10:00:00Z")),
            (self.artifacts[1]["workflow_run"], dict(head_repository_id=99)),
            (self.artifacts[4], dict(digest="sha256:" + "e" * 64)),
            (builds["macos-arm64"], dict(artifact=1)), (builds["linux-x64"], dict(target="linux-arm64")),
        ]:
            with self.subTest(changed=changed), patch.dict(obj, changed), self.assertRaises(ValueError):
                stable.verify_artifacts(self.bundle, self.head, 42, 2, builds)

    def test_no_validation_or_wrong_source(self):
        for obj, changed in [
            (self.manifest, dict(mode="validation")),
            (self.manifest["floorp"], dict(head_sha="0" * 40)),
            (self.manifest["floorp"], dict(workflow_run_id=43)),
            (self.bundle, dict(name=stable.BUNDLE + "-validation")),
        ]:
            with self.subTest(changed=changed), patch.dict(obj, changed), self.assertRaises(ValueError):
                self.resolve()

    def test_refuse_unpublished_or_unverified_previous(self):
        for obj, changed in [
            (self.release, dict(draft=True)), (self.release, dict(prerelease=True)),
            (self.release, dict(target_commitish="0" * 40)),
            (self.previous["targets"][0]["floorp_package"], dict(unsigned=True)),
            (self.previous, dict(mode="validation")), (self.release["assets"][0], dict(digest="")),
            (self.previous["targets"][3]["native_verifications"][1], dict(app_build_id="0" * 14)),
        ]:
            with self.subTest(changed=changed), patch.dict(obj, changed), self.assertRaises(ValueError):
                stable.previous()

    def test_reject_archive_before_extraction(self):
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "unsafe.zip"
            with zipfile.ZipFile(archive, "w") as data:
                data.writestr(stable.MANIFEST, "{}")
                data.writestr("../unexpected", b"")
                for i in range(14):
                    data.writestr(str(i), b"")
            with self.assertRaises(ValueError):
                stable._validated_manifest(archive, Path(temp) / "release")
            self.assertFalse((Path(temp) / "unexpected").exists())
