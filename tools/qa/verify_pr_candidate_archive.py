# SPDX-License-Identifier: MPL-2.0

"""Verify the ZIP for an already resolved Floorp PR candidate."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from threading import Timer
import zipfile


REPOSITORY = "Floorp-Projects/Floorp"
MAX_MANIFEST_BYTES = 16 * 1024
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024
DOWNLOAD_TIMEOUT_SECONDS = 180
LINUX_PACKAGE = re.compile(r"floorp-[A-Za-z0-9][A-Za-z0-9._@+-]*\.linux-x86_64\.tar\.xz")


class CandidateError(Exception):
    """A diagnostic safe to report without including downloaded data."""


def validate_manifest(manifest):
    if (
        not isinstance(manifest, dict)
        or type(manifest.get("schema_version")) is not int
        or manifest["schema_version"] != 1
        or manifest.get("repository") != REPOSITORY
        or manifest.get("target") != "linux-x64"
    ):
        raise CandidateError("Expected a Floorp Linux x64 candidate manifest")
    for field in ("pr_number", "run_id", "run_attempt"):
        value = manifest.get(field)
        if type(value) is not int or value <= 0:
            raise CandidateError(f"Candidate manifest has an invalid {field}")
    head_sha = manifest.get("head_sha")
    if not isinstance(head_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", head_sha):
        raise CandidateError("Candidate manifest has an invalid PR head SHA")

    artifact = manifest.get("artifact")
    if not isinstance(artifact, dict) or type(artifact.get("id")) is not int or artifact["id"] <= 0:
        raise CandidateError("Candidate manifest has an invalid artifact ID")
    expected_name = f"product-floorp-{manifest['run_id']}-{manifest['run_attempt']}"
    if artifact.get("name") != expected_name:
        raise CandidateError("Candidate manifest artifact name does not match the run attempt")
    digest = artifact.get("digest")
    if not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise CandidateError("Candidate manifest has an invalid artifact digest")
    return {
        "schema_version": 1,
        "repository": REPOSITORY,
        "pr_number": manifest["pr_number"],
        "head_sha": head_sha,
        "run_id": manifest["run_id"],
        "run_attempt": manifest["run_attempt"],
        "target": "linux-x64",
        "artifact": {"id": artifact["id"], "name": expected_name, "digest": digest},
    }


def read_manifest(path):
    try:
        with path.open("rb") as file:
            data = file.read(MAX_MANIFEST_BYTES + 1)
        if len(data) > MAX_MANIFEST_BYTES:
            raise CandidateError("Candidate manifest exceeds the size limit")
        return validate_manifest(json.loads(data))
    except (OSError, ValueError) as error:
        raise CandidateError("Could not read candidate manifest JSON") from error


def download_archive(artifact_id, target):
    endpoint = f"repos/{REPOSITORY}/actions/artifacts/{artifact_id}/zip"
    with subprocess.Popen(
        ["gh", "api", "--hostname", "github.com", endpoint],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        deadline = Timer(DOWNLOAD_TIMEOUT_SECONDS, process.kill)
        deadline.start()
        try:
            while chunk := process.stdout.read1(CHUNK_BYTES):
                if target.tell() + len(chunk) > MAX_ARCHIVE_BYTES:
                    raise CandidateError("Downloaded artifact exceeds the size limit")
                target.write(chunk)
            if process.wait() != 0:
                raise CandidateError("GitHub artifact download failed or timed out")
        finally:
            deadline.cancel()
            if process.poll() is None:
                process.kill()


def verify_archive(archive, expected_digest):
    size = archive.seek(0, 2)
    if size == 0 or size > MAX_ARCHIVE_BYTES:
        raise CandidateError("Downloaded artifact exceeded the size limit or was empty")
    archive.seek(0)
    hasher = hashlib.sha256()
    while chunk := archive.read(CHUNK_BYTES):
        hasher.update(chunk)
    digest = f"sha256:{hasher.hexdigest()}"
    if digest != expected_digest:
        raise CandidateError("Artifact archive SHA-256 does not match the candidate manifest")

    try:
        with zipfile.ZipFile(archive) as zipped:
            members = zipped.infolist()
            if len(members) != 1:
                raise CandidateError("Candidate ZIP must contain exactly one package")
            member = members[0]
            name = member.filename
            if member.orig_filename != name or len(name) > 255 or not LINUX_PACKAGE.fullmatch(name):
                raise CandidateError("Candidate ZIP must contain a Floorp Linux package basename")
            mode = member.external_attr >> 16
            if (
                stat.S_IFMT(mode) not in (0, stat.S_IFREG)
                or mode & 0o111
                or member.external_attr & 0x10
            ):
                raise CandidateError("Candidate package must be a non-executable regular file")
            if not 0 < member.file_size <= MAX_ARCHIVE_BYTES:
                raise CandidateError("Candidate package exceeded the size limit or was empty")
            # Opening the member compares the central name to the local header without extracting it.
            with zipped.open(member):
                return {
                    "digest": digest,
                    "size_bytes": size,
                    "member": name,
                    "member_size_bytes": member.file_size,
                }
    except (zipfile.BadZipFile, RuntimeError, ValueError) as error:
        raise CandidateError("Downloaded artifact does not contain a valid ZIP package entry") from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        manifest = read_manifest(args.manifest)
        artifact = manifest["artifact"]
        with tempfile.TemporaryFile() as archive:
            download_archive(artifact["id"], archive)
            verified = verify_archive(archive, artifact["digest"])
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps({**manifest, "archive": verified}, indent=2) + "\n", encoding="utf-8")
    except CandidateError as error:
        print(f"PR QA candidate: {error}", file=sys.stderr)
        return 1
    except OSError:
        print("PR QA candidate: could not download the archive or write the receipt", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
