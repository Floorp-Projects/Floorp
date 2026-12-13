# SPDX-License-Identifier: MPL-2.0
"""Bind QA to the same production v2 bundle used by publish_release.yml."""

import json
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile

from cases import require
from contract import positive, read_json
from pr_build import REPOSITORY, github_api
from transport import PACKAGES, download

BUNDLE = "floorp-release-bundle-v2"
MANIFEST = "release-manifest-set-v2.json"
# macOS uses the same universal package on two distinct native runners.
TARGETS = {
    "linux-x64": ("linux", "x86_64"),
    "linux-arm64": ("linuxAarch64", "aarch64"),
    "windows-x64": ("windows", "x86_64"),
    "macos-x64": ("mac", "x86_64"),
    "macos-arm64": ("mac", "aarch64"),
}


def _one(items, **keys):
    matches = [i for i in items if all(i[k] == v for k, v in keys.items())]
    require(len(matches) == 1, "Missing or ambiguous Stable identity")
    return matches[0]


def _digest(value: str) -> str:
    require(isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value),
            "Missing GitHub SHA-256")
    return value[7:]


def _asset(release: dict, name: str) -> dict:
    asset = _one(release["assets"], name=name)
    require(positive(asset["id"]) and asset["state"] == "uploaded",
            "Invalid Stable release asset")
    return asset


def previous(tag: str | None = None) -> dict:
    """Pin published packages for a synthetic upgrade. Explicit tags are for trials."""
    pattern = r"v[0-9]+\.[0-9]+\.[0-9]+"
    require(tag is None or re.fullmatch(pattern, tag), "Invalid Stable release tag")
    release = github_api(f"releases/tags/{tag}" if tag else "releases/latest")
    actual = release["tag_name"]
    require(re.fullmatch(pattern, actual) and tag in (None, actual)
            and release["draft"] is False and release["prerelease"] is False,
            "Expected a published Stable release")
    asset = _asset(release, MANIFEST)
    require(0 < asset["size"] <= 1024 * 1024, "Invalid release manifest size")
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / MANIFEST
        download(f"releases/assets/{asset['id']}", path, _digest(asset["digest"]), asset["size"])
        manifest = read_json(path)
    head = manifest["floorp"]["head_sha"]
    build = manifest["runtime"]["expected_build_id"]
    require(manifest["schema_version"] == 2 and manifest["mode"] == "production"
            and manifest["channel"] == "release" and manifest["floorp"]["repository"] == REPOSITORY
            and manifest["floorp"]["release_tag"] == actual == "v" + manifest["noraneko_version"]
            and re.fullmatch(r"[0-9a-f]{40}", head) and head == release["target_commitish"]
            and re.fullmatch(r"[0-9]{14}", build)
            and re.fullmatch(r"[0-9]+\.[0-9]+(?:\.[0-9]+)?", manifest["version"]),
            "Previous Stable provenance mismatch")
    result = {}
    for target, (key, arch) in TARGETS.items():
        name = PACKAGES[target]
        record = _one(manifest["targets"], target_key=key)
        native = _one(record["native_verifications"], native_arch=arch)
        package = manifest["release_files"][key]
        asset = _asset(release, name)
        require(record["floorp_package"]["unsigned"] is False
                and native["app_build_id"] == native["platform_build_id"] == build
                and re.fullmatch(r"[0-9a-f-]{36}", native["build_id2"])
                and package["name"] == name and package["size"] == asset["size"] > 0,
                "Previous Stable package mismatch")
        result[target] = dict(head=head, asset=asset["id"], name=name, target=target,
                              sha256=_digest(asset["digest"]), version=manifest["version"],
                              floorp_version=manifest["noraneko_version"],
                              build_id=build, build_id2=native["build_id2"])
    return result


def verify_artifacts(bundle: dict, head: str, run: int, attempt: int,
                     candidates: dict | None = None) -> None:
    """Recheck GitHub provenance without downloading the bundle at the final gate."""
    require(set(bundle) == {"name", "id", "digest"} and bundle["name"] == BUNDLE
            and positive(bundle["id"]) and positive(run) and positive(attempt),
            "Invalid release bundle")
    identities = {bundle["id"]: _digest(bundle["digest"])}
    if candidates is not None:
        require(candidates.keys() == TARGETS.keys(), "Missing Stable target")
        for target, candidate in candidates.items():
            require((candidate["head"], candidate["run"], candidate["attempt"], candidate["target"])
                    == (head, run, attempt, target), "Candidate context changed")
            artifact = candidate["artifact"]
            require(positive(artifact) and identities.get(artifact, candidate["digest"]) == candidate["digest"],
                    "Inconsistent installer identity")
            identities[artifact] = candidate["digest"]
        require(candidates["macos-x64"]["artifact"] == candidates["macos-arm64"]["artifact"],
                "Expected a single universal macOS package")
        require(len(identities) == 5, "Expected one bundle and four installer artifacts")
    source = github_api(f"actions/runs/{run}")
    repository = source["repository"]
    require(source["id"] == run and source["run_attempt"] == attempt
            and repository["full_name"] == REPOSITORY and positive(repository["id"])
            and source["head_repository"]["id"] == repository["id"]
            and source["event"] == "workflow_dispatch" and source["head_branch"] == "main"
            and source["path"] == ".github/workflows/package_and_publish_release.yml"
            and source["head_sha"] == head, "Wrong Stable run or attempt")
    for artifact, digest in identities.items():
        item = github_api(f"actions/artifacts/{artifact}")
        origin = item["workflow_run"]
        # GitHub artifact metadata has no attempt. Reject partial reruns which
        # carry packages or a bundle over from an earlier attempt of the run.
        require(item["id"] == artifact and item["expired"] is False
                and origin["id"] == run and origin["head_sha"] == head and origin["head_branch"] == "main"
                and origin["repository_id"] == origin["head_repository_id"] == repository["id"]
                and item["created_at"] >= source["run_started_at"]
                and 0 < item["size_in_bytes"] <= 4 * 1024**3
                and _digest(item["digest"]) == digest
                and (artifact != bundle["id"] or item["name"] == BUNDLE),
                "Stale or mismatched release artifact")


def _validated_manifest(archive: Path, directory: Path) -> dict:
    with zipfile.ZipFile(archive) as source:
        names = source.namelist()
        require(len(names) == len(set(names)) == 16 and MANIFEST in names
                and all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]+", n) for n in names)
                and sum(i.file_size for i in source.infolist()) <= 4 * 1024**3,
                "Unexpected release bundle layout")
        source.extractall(directory)
    # Same native-verification, signature mode and file checks as publication.
    output = subprocess.check_output([
        "deno", "run", "--allow-read", "tools/src/release_provenance.ts",
        "validate-release-bundle", "--production", "--bundle-dir", str(directory),
    ], timeout=240)
    return json.loads(output)


def resolve(bundle: dict, head: str, run: int, attempt: int) -> dict:
    verify_artifacts(bundle, head, run, attempt)
    with tempfile.TemporaryDirectory() as temp:
        archive = Path(temp) / "bundle.zip"
        download(f"actions/artifacts/{bundle['id']}/zip", archive, _digest(bundle["digest"]), 4 * 1024**3)
        directory = Path(temp) / "release"
        manifest = _validated_manifest(archive, directory)
        require(manifest["mode"] == "production" and manifest["floorp"]["head_sha"] == head
                and manifest["floorp"]["workflow_run_id"] == run,
                "Release manifest source mismatch")
        # The production validator recomputes every entry in hashes.txt.
        hashes = {name: sha for sha, name in (
            line.split("  ") for line in (directory / "hashes.txt").read_text().splitlines()
        )}
        fixtures = previous()
        result = {}
        for target, (key, arch) in TARGETS.items():
            record = _one(manifest["targets"], target_key=key)
            package = record["floorp_package"]
            native = _one(record["native_verifications"], native_arch=arch)
            require(fixtures[target]["head"] != head, "Previous Stable is this candidate")
            result[target] = dict(
                head=head, run=run, attempt=attempt, target=target, artifact=package["artifact_id"],
                digest=_digest(package["artifact_digest"]), version=manifest["version"],
                floorp_version=manifest["noraneko_version"],
                build_id=native["app_build_id"], build_id2=native["build_id2"],
                sha256=hashes[PACKAGES[target]],
                previous=fixtures[target],
            )
    verify_artifacts(bundle, head, run, attempt, result)
    return result
