# SPDX-License-Identifier: MPL-2.0
"""Verify one flat Daylight device bundle against an external Ed25519 pin.

manifest.json is contract.canonical({schema:1, binding, duration_ms, stages,
artifacts, files}). artifacts maps decimal artifact IDs to input SHA-256.
files maps the three PNGs and every <stage>.json to their exact SHA-256.
Each log object has stage, record (the stage without log_sha256), and native
(the original redacted trace text). signature.json contains only signature,
the lowercase hex detached signature over the complete manifest bytes.

The device signer attests to the input bytes and native observations. This
reader never downloads an input, starts a candidate or imports bundle code.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import zlib

from cases import require
import contract


CAPTURES = {name: name + ".png" for name in ("contact", "baseline", "results")}
MAX_FILE = 8 * 1024**2
MAX_BUNDLE = 96 * 1024**2


def _hash(raw):
    return hashlib.sha256(raw).hexdigest()


def _object(raw):
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=contract.unique)
    require(type(value) is dict, "Invalid device object")
    return value


def _file(path, limit):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= limit,
            "Missing or invalid device file")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) == info.st_size, "Changed device file")
    return data


def _signature(public_key, detached, raw):
    require(isinstance(public_key, str) and re.fullmatch("[0-9a-f]{64}", public_key),
            "Missing Ed25519 device pin")
    require(set(detached) == {"signature"} and isinstance(detached["signature"], str)
            and re.fullmatch("[0-9a-f]{128}", detached["signature"]), "Invalid device signature")
    openssl = shutil.which("openssl")
    require(openssl, "Device verifier unavailable")
    # RFC 8410 SubjectPublicKeyInfo, fixed Ed25519 OID followed by the pinned key.
    spki = bytes.fromhex("302a300506032b6570032100" + public_key)
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        (folder / "public.der").write_bytes(spki)
        (folder / "message").write_bytes(raw)
        (folder / "signature").write_bytes(bytes.fromhex(detached["signature"]))
        env = {"OPENSSL_CONF": os.devnull}
        if os.name == "nt":
            env["SystemRoot"] = os.environ["SystemRoot"]
        result = subprocess.run(
            [str(Path(openssl).resolve()), "pkeyutl", "-verify", "-rawin", "-pubin",
             "-keyform", "DER", "-inkey", "public.der", "-in", "message", "-sigfile", "signature"],
            cwd=folder, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=10)
        require(result.returncode == 0, "Unverified device signature")


def _frame(raw):
    # contract.png already bounded and validated the decompressed stream.
    # A change of metadata or compression alone is not another observation.
    chunks = bytearray()
    pos = 8
    while pos < len(raw):
        end = pos + 12 + int.from_bytes(raw[pos:pos+4], "big")
        if raw[pos+4:pos+8] == b"IDAT":
            chunks.extend(raw[pos+8:end-4])
        pos = end
    return raw[16:29], _hash(zlib.decompress(chunks))


def _verify(plan, target, item, root, public_key, used):
    key = item["key"]
    require(plan["mode"] == "pr" and item["automation"] == "device" and item["required"] is True
            and key in contract.DAYLIGHT and target in item["targets"]
            and [contract.canonical(c) for c in plan["cases"] if c["key"] == key] == [contract.canonical(item)],
            "Unplanned device case")
    identity = contract.binding(plan, target, item)
    candidate = identity["candidate"]
    require(candidate["head"] == plan["head"] and candidate["target"] == target
            and all(contract.positive(v) for v in (plan["run"], plan["attempt"], candidate["artifact"]))
            and re.fullmatch("[0-9a-f]{64}", candidate["digest"]), "Invalid device candidate")
    logs = {name: name + ".json" for name in contract.daylight_checks(key, target)}
    files = set(CAPTURES.values()) | set(logs.values())
    require(stat.S_ISDIR(root.lstat().st_mode) and
            {path.name for path in root.iterdir()} == files | {"manifest.json", "signature.json"},
            "Incomplete or unexpected device bundle")

    raw = _file(root / "manifest.json", 256 * 1024)
    detached = _file(root / "signature.json", 1024)
    _signature(public_key, _object(detached), raw)
    doc = _object(raw)
    require(set(doc) == {"schema", "binding", "duration_ms", "stages", "artifacts", "files"}
            and contract.canonical(doc) == raw and type(doc["schema"]) is int and doc["schema"] == 1
            and contract.canonical(doc["binding"]) == contract.canonical(identity)
            and contract.positive(doc["duration_ms"]) and type(doc["files"]) is dict
            and set(doc["files"]) == files, "Device manifest or binding mismatch")
    stages = tuple((name, tuple(row.items())) for name, row in doc["stages"].items())
    records = contract.daylight_proof(key, dict(target=target, stages=stages, head=plan["head"]))
    artifacts = doc["artifacts"]
    require(type(artifacts) is dict and set(artifacts) == {str(r["artifact"]) for r in records.values()}
            and all(artifacts[str(r["artifact"])] == r["input_sha256"] for r in records.values()),
            "Device input identity mismatch")

    evidence = {"manifest.json": _hash(raw), "signature.json": _hash(detached)}
    remaining = MAX_BUNDLE - len(raw) - len(detached)

    def read(name):
        nonlocal remaining
        data = _file(root / name, min(remaining, MAX_FILE))
        remaining -= len(data)
        evidence[name] = _hash(data)
        require(evidence[name] == doc["files"][name], "Device file digest mismatch")
        return data

    seen = set()
    for stage, name in logs.items():
        log = _object(read(name))
        record = records[stage].copy()
        require(record.pop("log_sha256") == evidence[name] and set(log) == {"stage", "record", "native"}
                and log["stage"] == stage and contract.canonical(log["record"]) == contract.canonical(record)
                and isinstance(log["native"], str) and log["native"].strip(), "Wrong native device log")
        native = _hash(log["native"].strip().replace("\r\n", "\n").encode("utf-8"))
        fingerprints = {native, evidence[name]}
        require(fingerprints.isdisjoint(seen) and fingerprints.isdisjoint(used), "Repeated native device log")
        seen.update(fingerprints)

    images = {label: read(name) for label, name in CAPTURES.items()}
    contract.png(images["contact"])
    encoded = {k: base64.b64encode(v).decode("ascii") for k, v in images.items()}
    contract.check_views(key, dict(screenshot=encoded.pop("contact"), views=tuple(encoded.items())))
    require(len({_frame(raw) for raw in images.values()}) == len(images), "Repeated device frame")
    result = dict(**identity, status="pass", duration_ms=doc["duration_ms"], version=candidate["version"],
                  build_id=candidate["build_id"], observed=dict(stages=records, captures=CAPTURES.copy()),
                  evidence=evidence)
    used.update(seen)
    return result


def verify(plan, target, item, root, public_key, *, used=None):
    """Return a JSON-safe verified row. Share a set via used across a collection."""
    try:
        return _verify(plan, target, item, Path(root), public_key, set() if used is None else used)
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError,
            OverflowError, RecursionError, zlib.error) as exc:
        raise ValueError("Missing or invalid device evidence") from exc
