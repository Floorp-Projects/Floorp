# SPDX-License-Identifier: MPL-2.0
"""Collect successful, revision-pinned Daylight jobs for offline MAR approval."""

import configparser
from functools import lru_cache
import hashlib
import json
import lzma
import os
import re
import struct
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

from beta_pin import PIN
from check import REPO, candidate, ini, require, validate_product, verify_input
import update_feed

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

GENERATED_CONSTANTS = "noraneko-candidate/resource/modules/NoranekoConstants.sys.mjs"
GENERATED_CONSTANTS_LIMIT = 1024
MAR_METADATA_COMPRESSED_LIMIT = 4096
MAR_METADATA_PLAINTEXT_LIMIT = 4096
MAR_LZMA_MEMORY_LIMIT = 16 * 1024 * 1024
GENERATED_IDENTITY = re.compile(
    r"//#region \.\./\.\./browser-features/modules/modules/NoranekoConstants\.sys\.mts\n"
    r"const NoranekoConstants = Object\.freeze\(\{\n"
    r"\tversion2: \"((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"-daylight\.(?:[1-9][0-9]{0,4}))\",\n"
    r"\tbuildID2: \"([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\"\n"
    r"\}\);\n"
    r"//#endregion\n"
    r"export \{ NoranekoConstants \};\n"
)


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


SIGNING_FILES = {
    ".github/workflows/daylight-os-signing.yml",
    ".github/workflows/assets/windows/7zSD.sfx",
    "tools/check_windows_signing.py",
    "tools/validate_macos_helper_trust.py",
} | {".github/daylight/" + name for name in (
    "candidate.json", "check.py", "signpath.py", "windows_tree.py", "app.tag", "mac.py", "mac.sh",
    "firefox.browser.xml", "media-plugin-helper.xml", "plugin-container.xml",
    "security-module-helper.xml",
)}


@lru_cache(maxsize=4)
def signing_blobs(sha):
    require(re.fullmatch("[0-9a-f]{40}", sha), "Invalid signing commit")
    tree = json.loads(subprocess.check_output([
        "gh", "api", f"repos/{REPO}/git/trees/{sha}?recursive=1",
    ]))
    require(tree["truncated"] is False, "Incomplete signing tree")
    files = {f["path"]: (f["mode"], f["sha"]) for f in tree["tree"]
             if f["path"] in SIGNING_FILES and f["type"] == "blob"}
    require(set(files) == SIGNING_FILES, "Missing signing inputs")
    return files


def signed_receipts():
    path = Path(__file__).with_name("signed-receipts.json")
    if not path.exists():
        return {}
    pins = json.loads(path.read_bytes())
    require(set(pins) == {"candidate_sha256", "windows", "mac"},
            "Expected both signed receipts")
    return pins


def source_revision(target):
    if target == "linux":
        return candidate()["product_commit"]
    pins = signed_receipts()
    if not pins:
        return os.environ["GITHUB_SHA"]
    raw = Path(__file__).with_name("candidate.json").read_bytes()
    require(hashlib.sha256(raw).hexdigest() == pins["candidate_sha256"]
            and target in pins and re.fullmatch("[0-9a-f]{40}", pins[target]["head_sha"]),
            "Stale or incomplete signing receipts")
    revision = pins[target]["head_sha"]
    require(signing_blobs(revision) == signing_blobs(os.environ["GITHUB_SHA"]),
            "Signing inputs changed")
    return revision


def verify_signed(target, run, artifact, role):
    require(run["head_sha"] == source_revision(target), "Wrong signing revision")
    pins = signed_receipts()
    if pins:
        entry = pins[target]
        require(run["id"] == entry["id"] and entry[role] == {
            "id": artifact["id"], "digest": artifact["digest"],
        }, "Unreviewed signed artifact")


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
        else:
            verify_signed(target, run, artifact, "installer")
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
            else:
                verify_signed(target, run, companion, "companion")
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


def generated_identity(raw):
    require(
        type(raw) is bytes and len(raw) <= GENERATED_CONSTANTS_LIMIT,
        "Invalid generated Daylight identity",
    )
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError as error:
        raise ValueError("Invalid generated Daylight identity") from error
    match = GENERATED_IDENTITY.fullmatch(text)
    require(match, "Invalid generated Daylight identity")
    try:
        update_feed.machine_parts(match[1])
    except ValueError as error:
        raise ValueError("Invalid generated Daylight identity") from error
    return match.groups()


def require_generated_identity(raw, machine, buildid2):
    require(
        generated_identity(raw) == (machine, buildid2),
        "Generated Daylight identity mismatch",
    )


def generated_file_bytes(path):
    require(path.is_file(), "Missing generated Daylight identity")
    require(path.stat().st_size <= GENERATED_CONSTANTS_LIMIT, "Invalid generated Daylight identity")
    with path.open("rb") as file:
        return file.read(GENERATED_CONSTANTS_LIMIT + 1)


def version_data(config, meta, buildid2):
    require(
        config["Profile"] == "Floorp-Daylight"
        and config["RemotingName"] == "floorp-daylight"
        and config["Version"] == PIN["version"]
        and update_feed.valid_build_id(config["BuildID"]),
        "Wrong Daylight identity",
    )
    require(
        meta["flavor"] == "daylight"
        and meta["geckoVersion"] == PIN["version"]
        and update_feed.validate_display(meta.get("displayVersion"))
        and update_feed.machine_parts(meta["machineVersion"])
        and meta["machineVersion"].endswith("." + meta["snapshotSequence"]),
        "Wrong snapshot",
    )
    require(update_feed.UUIDV7.fullmatch(buildid2), "Wrong Daylight buildID2")
    return (
        meta["machineVersion"],
        config["BuildID"],
        meta["geckoVersion"],
        meta["displayVersion"],
        buildid2,
    )


def version(app):
    config = ini(app / "application.ini")["App"]
    path = app / "daylight-version.json"
    buildid2 = app / "browser/buildid2"
    require(path.is_file() and buildid2.is_file(), "Missing Daylight snapshot metadata")
    meta = json.loads(path.read_bytes())
    result = version_data(config, meta, buildid2.read_text())
    require_generated_identity(
        generated_file_bytes(app / GENERATED_CONSTANTS), result[0], result[4]
    )
    return result


def metadata_version(row):
    return (
        row["machineVersion"],
        row["buildID"],
        row["geckoVersion"],
        row["displayVersion"],
        row["buildID2"],
    )


def mar_index(path):
    size = path.stat().st_size
    with path.open("rb") as file:
        header = file.read(8)
        require(len(header) == 8 and header[:4] == b"MAR1", "Invalid MAR")
        index = struct.unpack(">I", header[4:])[0]
        require(128 <= index < size - 4, "Invalid MAR index")
        file.seek(index)
        raw = file.read(4)
        require(len(raw) == 4, "Invalid MAR index")
        length = struct.unpack(">I", raw)[0]
        require(length == size - index - 4 and length <= 16_000_000, "Invalid MAR index")
        table = file.read(length)
        require(len(table) == length, "Invalid MAR index")
    entries = {}
    position = 0
    while position < len(table):
        require(position + 13 <= len(table), "Invalid MAR index entry")
        start, content_size, _flags = struct.unpack_from(">III", table, position)
        end = table.find(b"\x00", position + 12)
        require(end != -1, "Invalid MAR index entry")
        try:
            name = table[position + 12:end].decode()
        except UnicodeDecodeError as error:
            raise ValueError("Invalid MAR index entry") from error
        require(
            name and name not in entries and start + content_size <= index,
            "Invalid MAR index entry",
        )
        entries[name] = (start, content_size)
        position = end + 1
    return entries


def inflate_member(raw):
    decompress = lzma.LZMADecompressor(memlimit=MAR_LZMA_MEMORY_LIMIT)
    try:
        data = decompress.decompress(raw, MAR_METADATA_PLAINTEXT_LIMIT + 1)
    except lzma.LZMAError as error:
        raise ValueError("Invalid MAR member") from error
    require(len(data) <= MAR_METADATA_PLAINTEXT_LIMIT and decompress.eof and not decompress.unused_data,
            "Invalid MAR member")
    return data


def ini_bytes(raw):
    data = configparser.ConfigParser(interpolation=None)
    try:
        data.read_string(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, configparser.Error) as error:
        raise ValueError("Invalid MAR application metadata") from error
    return data


def mar_version(path, target):
    require(target in FILES, "Unsupported target")
    prefix = "Contents/Resources/" if target == "mac" else ""
    entries = mar_index(path)
    with path.open("rb") as file:
        def member(name):
            require(name in entries, "Missing MAR metadata member")
            start, content_size = entries[name]
            require(
                0 < content_size <= MAR_METADATA_COMPRESSED_LIMIT,
                "Invalid MAR metadata member size",
            )
            file.seek(start)
            raw = file.read(content_size)
            require(len(raw) == content_size, "Invalid MAR member")
            return inflate_member(raw)

        try:
            config = ini_bytes(member(prefix + "application.ini"))["App"]
            meta = json.loads(member(prefix + "daylight-version.json"))
            buildid2 = member(prefix + "browser/buildid2").decode()
            constants = member(prefix + GENERATED_CONSTANTS)
        except (KeyError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError("Invalid MAR snapshot metadata") from error
    try:
        result = version_data(config, meta, buildid2)
    except (AttributeError, KeyError, TypeError) as error:
        raise ValueError("Invalid MAR snapshot metadata") from error
    require_generated_identity(constants, result[0], result[4])
    return result


def require_mar_version(path, target, expected):
    require(mar_version(path, target) == tuple(expected), "MAR metadata mismatch")


def verify_header(header, size):
    require(
        len(header) == 128
        and header[:4] == b"MAR1"
        and struct.unpack(">QIIII", header[8:32]) == (size, 0, 1, 104, 1)
        and header[32:] == (b"floorp-daylight\x00" + PIN["version"].encode() + b"\x00").ljust(96, b"\x00"),
        "Unexpected MAR product",
    )


def pack(root, *, scheduled_pin=None):
    pin = candidate() if scheduled_pin is None else scheduled_pin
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
        machine, build, gecko, display, buildid2 = version(app)
        metadata[target].update(
            machineVersion=machine,
            buildID=build,
            geckoVersion=gecko,
            displayVersion=display,
            buildID2=buildid2,
        )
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
            MOZ_PRODUCT_VERSION=PIN["version"],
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
        require_mar_version(output, target, metadata_version(metadata[target]))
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
