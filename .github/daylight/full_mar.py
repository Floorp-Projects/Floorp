# SPDX-License-Identifier: MPL-2.0
"""Collect successful, same-revision Daylight jobs for offline MAR approval."""

import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

from check import REPO, candidate, ini, require, validate_product, verify_input

FILES = {
    "linux": ("daylight-linux-unsigned", "floorp-daylight-linux-x86_64.tar.xz"),
    "windows": (
        "daylight-windows-signed",
        "floorp-daylight-windows-x86_64.installer.exe",
    ),
    "mac": ("daylight-macos-signed", "floorp-daylight-macOS-universal.dmg"),
}
EXTRA = {
    "linux": ("daylight-mar-tools", {"mar", "common.sh", "make_full_update.sh"}),
    "mac": ("daylight-macos-tree", {"daylight-macos-tree.tar"}),
}


def api(path):
    return json.loads(
        subprocess.check_output(["gh", "api", f"repos/{REPO}/actions/{path}"])
    )


def validate_run(run, target, sha):
    workflow = "daylight-candidate" if target == "linux" else "daylight-os-signing"
    require(
        run["repository"]["id"] == run["head_repository"]["id"] == 437505831
        and run["path"] == f".github/workflows/{workflow}.yml"
        and run["head_branch"] == "main"
        and run["head_sha"] == sha
        and run["event"] == "workflow_dispatch"
        and run["run_attempt"] == 1
        and run["status"] == "completed"
        and run["conclusion"] == "success",
        "Expected one successful Daylight job on the same main revision",
    )


def extract(artifact, run, files, destination):
    require(
        not artifact["expired"]
        and artifact["workflow_run"]["id"] == run["id"]
        and artifact["workflow_run"]["head_sha"] == run["head_sha"],
        "Invalid artifact source",
    )
    archive = destination.parent / (artifact["name"] + ".zip")
    with archive.open("xb") as out:
        subprocess.run(
            ["gh", "api", f"repos/{REPO}/actions/artifacts/{int(artifact['id'])}/zip"],
            stdout=out,
            check=True,
        )
    with archive.open("rb") as stream:
        require(
            artifact["digest"]
            == "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest(),
            "ZIP digest mismatch",
        )
    with zipfile.ZipFile(archive) as z:
        require(
            sorted(z.namelist()) == sorted(files)
            and all(0 < f.file_size < 3_000_000_000 for f in z.infolist()),
            "Unexpected artifact contents",
        )
        z.extractall(destination)
    archive.unlink()
    return {"id": artifact["id"], "digest": artifact["digest"]}


def source_revision(target):
    # Both signers and the MAR collector must share one reviewed workflow revision.
    return candidate()["product_commit"] if target == "linux" else os.environ["GITHUB_SHA"]


def collect(root):
    payload = root / "payload"
    payload.mkdir()
    receipts = {}
    for target, (name, file) in FILES.items():
        request = os.environ[target.upper()]
        require(
            re.fullmatch("[1-9][0-9]{0,18}:[0-9a-f]{64}", request),
            "Expected artifact ID:SHA256",
        )
        aid, digest = request.split(":")
        artifact = api("artifacts/" + aid)
        require(
            artifact["name"] == name and artifact["digest"] == "sha256:" + digest,
            "Wrong installer artifact",
        )
        run = api("runs/" + str(int(artifact["workflow_run"]["id"])))
        require(str(artifact["id"]) == aid, "Wrong artifact ID")
        validate_run(run, target, source_revision(target))
        if target == "linux":
            verify_input("linux", run, artifact)
        entry = {"run": run["id"], "installer": extract(artifact, run, {file}, payload)}
        if target in EXTRA:
            extra, files = EXTRA[target]
            items = api(f"runs/{run['id']}/artifacts?per_page=100")["artifacts"]
            (match,) = [a for a in items if a["name"] == extra]
            companion = api(f"artifacts/{int(match['id'])}")
            require(companion["name"] == extra and companion["id"] == match["id"],
                    "Wrong companion artifact")
            if target == "linux":
                verify_input("linux_tools", run, companion)
            entry["companion"] = extract(companion, run, files, root / "companions")
        receipts[target] = entry
    (root / "sources.json").write_text(json.dumps(receipts))


def unpack(file, root):
    with tarfile.open(file) as tar:
        members = tar.getmembers()
        require(
            sum(m.size for m in members) < 4_000_000_000
            and all(m.isdir() or m.isfile() for m in members),
            "Invalid product tree",
        )
        tar.extractall(root, members=members, filter="data")


def version(app):
    config = ini(app / "application.ini")["App"]
    require(
        config["Profile"] == "Floorp-Daylight"
        and config["RemotingName"] == "floorp-daylight"
        and config["Version"] == "163.0"
        and re.fullmatch("[0-9]{14}", config["BuildID"]),
        "Wrong Daylight identity",
    )
    path = app / "daylight-version.json"
    if path.is_file():
        meta = json.loads(path.read_bytes())
    else:
        with zipfile.ZipFile(app / "omni.ja") as omni:
            meta = json.loads(omni.read(path.name))
    require(
        meta["flavor"] == "daylight"
        and meta["geckoVersion"] == "163.0"
        and re.fullmatch(
            r"[0-9]+\.[0-9]+\.[0-9]+-daylight\.[1-9][0-9]*", meta["machineVersion"]
        )
        and meta["machineVersion"].endswith("." + meta["snapshotSequence"]),
        "Wrong snapshot",
    )
    return meta["machineVersion"], config["BuildID"]


def verify_header(header, size):
    require(
        len(header) == 128
        and header[:4] == b"MAR1"
        and struct.unpack(">QIIII", header[8:32]) == (size, 0, 1, 104, 1)
        and header[32:] == b"floorp-daylight\x00163.0\x00".ljust(96, b"\x00"),
        "Unexpected MAR product",
    )


def pack(root):
    pin = candidate()
    require(os.environ["SEQUENCE"] == pin["sequence"], "Unreviewed sequence")
    payload = root / "payload"
    tools = root / "companions"
    trees = root / "trees"
    win = trees / "windows"
    subprocess.run(
        ["7z", "x", "-y", payload / FILES["windows"][1], "-o" + str(win)], check=True
    )
    validate_product(win, "windows")
    unpack(payload / FILES["linux"][1], trees)
    unpack(tools / "daylight-macos-tree.tar", trees)
    products = {
        "windows": win / "core",
        "linux": trees / "floorp",
        "mac": trees / "Floorp Daylight.app",
    }
    metadata = json.loads((root / "sources.json").read_bytes())
    versions = set()
    for target, folder in products.items():
        app = folder / "Contents/Resources" if target == "mac" else folder
        machine, build = version(app)
        metadata[target].update(machineVersion=machine, buildID=build)
        require(
            machine.endswith("-daylight." + os.environ["SEQUENCE"]),
            "Unexpected sequence",
        )
        versions.add(machine)
        require((app / "precomplete").is_file(), "Missing update cleanup instructions")
        for f in folder.rglob("*"):
            require(
                not f.is_symlink()
                and not re.search(r'[$`"\\\x00-\x1f]', str(f.relative_to(folder))),
                "Nonportable package path",
            )
    require(len(versions) == 1, "Mixed Daylight versions")
    mar = tools / "mar"
    mar.chmod(0o755)
    for target, folder in products.items():
        output = payload / f"floorp-daylight-{target}-full.mar"
        env = dict(
            os.environ,
            MAR=str(mar),
            MAR_CHANNEL_ID="floorp-daylight",
            MOZ_PRODUCT_VERSION="163.0",
        )
        subprocess.run(
            [
                "bash",
                tools / "make_full_update.sh",
                "-q",
                output,
                folder,
                "floorp-daylight" if target == "windows" else "floorp",
            ],
            env=env,
            check=True,
        )
        with output.open("rb") as file:
            verify_header(file.read(128), output.stat().st_size)
        subprocess.run([mar, "-t", output], stdout=subprocess.DEVNULL, check=True)
    (payload / "candidate-metadata.json").write_text(
        json.dumps(
            {
                "channel": "daylight",
                "commit": os.environ["GITHUB_SHA"],
                "product": pin,
                "sources": metadata,
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    base = Path(os.environ["RUNNER_TEMP"]) / "daylight-mar"
    if sys.argv[1:] == ["collect"]:
        base.mkdir()
        collect(base)
    elif sys.argv[1:] == ["package"]:
        require("GH_TOKEN" not in os.environ, "Remove API credentials before packaging")
        pack(base)
    else:
        raise SystemExit("Expected collect or package")
