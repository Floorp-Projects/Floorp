# SPDX-License-Identifier: MPL-2.0
"""Bounded, digest-checked artifact transport, adapted from Floorp #3278."""
import hashlib
from pathlib import Path
import re
import shutil
import stat
import subprocess
from threading import Timer
from zipfile import ZipFile

from cases import require
from contract import execution_targets, positive
from pr_build import REPOSITORY, github_api

LIMIT = 512 * 1024**2
PACKAGES = {
    "linux-x64": "floorp-linux-x86_64.tar.xz",
    "linux-arm64": "floorp-linux-aarch64.tar.xz",
    "macos-arm64": "floorp-macOS-universal.dmg",
    "macos-x64": "floorp-macOS-universal.dmg",
    "windows-x64": "floorp-windows-x86_64.installer.exe",
}


def download(endpoint: str, path: Path, sha256: str, limit: int):
    # Never echo a signed redirect or pass a credential to the browser.
    require(re.fullmatch(r"(actions/artifacts/[1-9][0-9]*/zip|releases/assets/[1-9][0-9]*)", endpoint),
            "Invalid artifact endpoint")
    cmd = ["gh", "api", "--hostname", "github.com", f"repos/{REPOSITORY}/{endpoint}"]
    # Release assets need binary negotiation. Actions serves a ZIP redirect
    # through its standard API endpoint and rejects that Accept header.
    if endpoint.startswith("releases/assets/"):
        cmd.extend(["-H", "Accept: application/octet-stream"])
    checksum = hashlib.sha256()
    with path.open("xb") as out, subprocess.Popen(
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ) as process:
        deadline = Timer(300, process.kill)
        deadline.start()
        try:
            while chunk := process.stdout.read1(1024**2):
                require(out.tell() + len(chunk) <= limit, "Artifact exceeds limit")
                checksum.update(chunk)
                out.write(chunk)
            require(process.wait() == 0 and out.tell() and checksum.hexdigest() == sha256,
                    "Artifact download failed or SHA-256 changed")
        finally:
            deadline.cancel()
            if process.poll() is None:
                process.kill()


def unpack(archive, root, limit, expected_name=None):
    with ZipFile(archive) as zipped:
        files = zipped.infolist()
        require(0 < len(files) <= 256 and sum(f.file_size for f in files) <= limit, "Invalid ZIP size")
        if expected_name:
            require(len(files) == 1 and files[0].filename == expected_name, "Unexpected installer")
        for f in files:
            require(f.orig_filename == f.filename and re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}", f.filename)
                    and stat.S_IFMT(f.external_attr >> 16) in (0, stat.S_IFREG)
                    and f.file_size > 0 and not f.external_attr & 0x10, "Unexpected ZIP entry")
            if not expected_name:
                require(f.filename.endswith((".png", ".json")), "Unexpected evidence type")
            with zipped.open(f) as src, (root / f.filename).open("xb") as out:
                shutil.copyfileobj(src, out)


def fetch_package(candidate, root):
    root.mkdir(parents=True)
    name = PACKAGES[candidate["target"]]
    if "artifact" in candidate:
        archive = root / "package.zip"
        download(f"actions/artifacts/{candidate['artifact']}/zip", archive, candidate["digest"], LIMIT)
        unpack(archive, root, LIMIT, name)
    else:
        require(candidate["name"] == name, "Wrong release asset")
        download(f"releases/assets/{candidate['asset']}", root / name, candidate["sha256"], LIMIT)
    return root / name


def verify_package(path, expected):
    with path.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == expected, "Package bytes changed")


RESULT_LIMIT = 96 * 1024**2


def result_artifacts(plan):
    run = plan["run"]
    # workflow_run executes on protected main, not the pull request commit.
    # The independent case binding inside each result covers the PR head.
    probing = "probe" in plan and "feedback" not in plan
    prefix = "qa-probe" if probing else "qa-results"
    if "supplement" in plan:
        prefix = "qa-supplement"
    head = plan["base"] if plan["mode"] == "pr" else plan["head"]
    if plan["mode"] in ("release-trial", "pr-trial"):
        prefix, head = plan["mode"], plan["workflow_head"]
    listing = github_api(f"actions/runs/{run}/artifacts?per_page=100")
    require(positive(listing["total_count"]) and len(listing["artifacts"]) == listing["total_count"],
            "Incomplete evidence listing")
    selected = {}
    for target in execution_targets(plan):
        name = f"{prefix}-{run}-{plan['attempt']}-{target}"
        matches = [a for a in listing["artifacts"] if a["name"] == name]
        require(len(matches) == 1, "Missing or duplicate evidence artifact")
        artifact = matches[0]
        require(positive(artifact["id"]) and artifact["expired"] is False
                and artifact["workflow_run"]["id"] == run and artifact["workflow_run"]["head_sha"] == head
                and positive(artifact["size_in_bytes"]) and artifact["size_in_bytes"] <= RESULT_LIMIT
                and isinstance(artifact["digest"], str) and re.fullmatch("sha256:[0-9a-f]{64}", artifact["digest"]),
                "Unverifiable evidence artifact")
        selected[target] = artifact
    require(len({a["id"] for a in selected.values()}) == len(selected), "Reused evidence artifact")
    return selected


def receipts(selected):
    return {t: {"artifact": a["id"], "digest": a["digest"]} for t, a in selected.items()}


def fetch_results(plan, output):
    selected = result_artifacts(plan)
    roots = {}
    for target, artifact in selected.items():
        roots[target] = root = output / target
        root.mkdir(parents=True)
        archive = output / (target + ".zip")
        download(f"actions/artifacts/{artifact['id']}/zip", archive, artifact["digest"][7:], RESULT_LIMIT)
        require(archive.stat().st_size == artifact["size_in_bytes"], "Evidence artifact size changed")
        unpack(archive, root, RESULT_LIMIT)
    return roots, receipts(selected)
