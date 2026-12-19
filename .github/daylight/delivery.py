# SPDX-License-Identifier: MPL-2.0
"""Bind one scheduled release to a member-approved detached MAR receipt."""
import base64
from datetime import datetime, timezone
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile

import cycle
import fortnight as release
import full_mar
from check import PINS, REPO, require

CERT = Path(__file__).resolve().parents[1] / "patches/floorp-runtime/daylight/floorp-daylight-primary.der"
METADATA = "candidate-metadata.json"
REQUEST = "daylight-request-id"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def preimage(raw):
    full_mar.verify_header(raw[:128], len(raw))
    index, = struct.unpack_from(">I", raw, 4)
    require(128 < index < len(raw) - 4, "Invalid MAR index")
    table = bytearray(raw[index:])
    require(struct.unpack_from(">I", table)[0] == len(table) - 4, "Wrong index length")
    pos, offset, seen = 4, 128, set()
    while pos < len(table):
        start, size = struct.unpack_from(">II", table, pos)
        end = table.index(0, pos + 12)
        name = bytes(table[pos + 12:end])
        require(start == offset and size and name and name not in seen, "Bad MAR entry")
        seen.add(name)
        struct.pack_into(">I", table, pos, start + 392)
        pos = end + 1
        offset += size
    require(offset == index, "Incomplete MAR contents")
    header = struct.pack(">4sIQIII", b"MAR1", index + 392, len(raw) + 392, 1, 2, 384)
    return header + raw[20:index] + table


def assemble(data, signature):
    sig = base64.b64decode(signature, validate=True)
    require(len(sig) == 384 and sha(CERT.read_bytes()) == PINS[1028], "Wrong Daylight signer")
    with tempfile.TemporaryDirectory() as tmp:
        key, detached = Path(tmp) / "public.pem", Path(tmp) / "signature"
        detached.write_bytes(sig)
        subprocess.run(["openssl", "x509", "-inform", "DER", "-in", CERT, "-pubkey",
                        "-noout", "-out", key], check=True)
        result = subprocess.run(["openssl", "dgst", "-sha384", "-verify", key,
                                 "-signature", detached], input=data,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(result.returncode == 0, "Invalid Daylight signature")
    return data[:28] + sig + data[28:]


def inventory(root):
    files = {}
    for name in sorted(release.FILES):
        with (root / name).open("rb") as stream:
            files[name] = [os.fstat(stream.fileno()).st_size,
                           "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()]
    return files


def request(root, version, previous, run, artifact):
    meta = (root / METADATA).read_bytes()
    product = json.loads(meta)
    seq = release.version("v" + version)[3]
    require(product["channel"] == "daylight" and
            product["commit"] == run["head_sha"] == product["product"]["product_commit"] and
            product["product"]["sequence"] == str(seq) and
            product["sources"].keys() == full_mar.FILES.keys() and
            all(s["machineVersion"] == version and s["run"] == run["id"]
                for s in product["sources"].values()), "Mixed candidate")
    executor = os.environ["EXECUTOR"]
    require(re.fullmatch("[0-9a-f]{64}", executor) and
            re.fullmatch("sha256:[0-9a-f]{64}", artifact["digest"]), "Invalid pin")
    context = dict(version=version, previous=previous, sha=run["head_sha"], run=run["id"],
                   artifact=artifact["id"], digest=artifact["digest"], metadata=sha(meta),
                   files=inventory(root))
    hashes = {}
    for target in full_mar.FILES:
        data = preimage((root / f"floorp-daylight-{target}-full.mar").read_bytes())
        hashes[target] = hashlib.sha384(data).hexdigest()
    require(len(set(hashes.values())) == 3, "Repeated MAR")
    return canonical(dict(schema="floorp-daylight-mar-v1", executor=executor,
                          approval=sha(canonical(context)), hashes=hashes))


def prepare(tmp):
    env = os.environ
    work = tmp / "daylight-mar"
    run = dict(id=int(env["GITHUB_RUN_ID"]), head_sha=env["GITHUB_SHA"])
    digest = env["CANDIDATE_DIGEST"].removeprefix("sha256:")
    artifact = dict(id=int(env["CANDIDATE_ID"]), digest="sha256:" + digest)
    raw = request(work / "payload", env["MACHINE_VERSION"], int(env["PREVIOUS"]), run, artifact)
    (work / "request-id").write_text(sha(raw))
    with open(env["GITHUB_STEP_SUMMARY"], "a") as out:
        print("### Daylight", env["MACHINE_VERSION"], "MAR approval", file=out)
        print("Verify the successful run, source and candidate before approving.", file=out)
        print("Candidate", artifact["id"], artifact["digest"], file=out)
        print("\n```\n" + raw.decode() + "\napprove-daylight-mar-v1 " + sha(raw) + "\n```", file=out)


def release_notes(key, commit, files):
    return ("Experimental Daylight build. Manual downloads only. Apple platform passkeys "
             "are temporarily unavailable on macOS.\n\nDaylight approval `" + key + "` for `" + commit + "`\n\n" +
             "\n".join(f"- `{name}` {digest}" for name, (_, digest) in sorted(files.items())))


def reconcile(last):
    # The public immutable notes are written and compared before the PATCH.
    # Check them even when the publishing runner never received its response.
    body = last.get("body") or ""
    if "Daylight approval `" not in body:
        return
    marker = re.search(r"Daylight approval `([a-f0-9]{64})` for `([a-f0-9]{40})`", body)
    require(marker and last["target_commitish"] == marker[2], "Unexpected public target")
    files = {name: row[1:] for name, row in release.inventory(last).items()}
    require(last["name"] == "Floorp Daylight " + last["tag_name"][1:] and
            body == release_notes(marker[1], marker[2], files) and
            release.api("git/ref/tags/" + last["tag_name"])["object"]["sha"] == marker[2] and
            release.stable()[0] != last["id"], "Public Daylight release mismatch")


def lookup(tmp):
    last, due = release.previous()
    reconcile(last)
    if datetime.now(timezone.utc) < due:
        return
    run = cycle.previous_build(due)
    if not run or run["status"] != "completed":
        return
    cycle.validate_run(run, run["id"], run["head_sha"], finished=True)
    entries = cycle.artifacts(run)
    candidate = cycle.exact(run, entries, cycle.CANDIDATE)
    full_mar.extract(cycle.exact(run, entries, REQUEST), run, {"request-id"}, tmp / "lookup")
    key = (tmp / "lookup/request-id").read_text()
    require(re.fullmatch("[0-9a-f]{64}", key), "Bad request ID")
    return last, run, candidate, key


def stage(last, tag, commit, key, root):
    files = inventory(root)
    notes = release_notes(key, commit, files)
    fields = dict(tag_name=tag, target_commitish=commit, name="Floorp Daylight " + tag[1:],
                  body=notes, prerelease=True, draft=True)
    drafts = []
    for page in range(1, 101):
        rows = release.api(f"releases?per_page=100&page={page}")
        drafts.extend(r for r in rows if r["tag_name"] == tag)
        if len(rows) < 100:
            break
    else:
        raise ValueError("Incomplete draft history")
    if not drafts:
        drafts.append(json.loads(subprocess.check_output(
            ["gh", "api", "--method", "POST", f"repos/{REPO}/releases", "--input", "-"],
            input=canonical(dict(fields, make_latest="false")), stderr=subprocess.DEVNULL)))
    draft, = drafts
    path = f"releases/{int(draft['id'])}"
    for name in [*files, None]:
        draft = release.api(path)
        require(all(draft[k] == v for k, v in fields.items()), "Foreign draft")
        existing = {a["name"]: [a["size"], a["digest"]] for a in draft["assets"]}
        require(len(existing) == len(draft["assets"]) and
                all(files.get(k) == v for k, v in existing.items()), "Unexpected asset")
        if name and name not in existing:
            with (root / name).open("rb") as stream:
                upload = http.client.HTTPSConnection("uploads.github.com", timeout=300)
                try:
                    upload.request("POST", f"/repos/{REPO}/{path}/assets?name={name}", stream,
                                   {"Authorization": "Bearer " + os.environ["GH_TOKEN"],
                                    "Content-Type": "application/octet-stream",
                                    "Content-Length": str(files[name][0])})
                    require(upload.getresponse().status == 201, "Asset upload failed")
                finally:
                    upload.close()
    return release.proposal(last, draft)


def publish(tmp):
    last, run, artifact, key = lookup(tmp)
    require(key == os.environ["REQUEST_ID"] and not json.loads(release.APPROVAL.read_bytes()),
            "Changed request or manual plan")
    receipt = json.loads((tmp / "receipt.json").read_bytes())
    require(receipt["request"] == key and receipt["signatures"].keys() == full_mar.FILES.keys(),
            "Wrong receipt")
    root = tmp / "payload"
    full_mar.extract(artifact, run, release.FILES | {METADATA}, root)
    version = json.loads((root / METADATA).read_bytes())["sources"]["linux"]["machineVersion"]
    tag = "v" + version
    require(release.version(tag) > release.version(last["tag_name"]) and
            sha(request(root, version, last["id"], run, artifact)) == key, "Approval mismatch")
    for target, signature in receipt["signatures"].items():
        path = root / f"floorp-daylight-{target}-full.mar"
        path.write_bytes(assemble(preimage(path.read_bytes()), signature))
    head = os.environ["GITHUB_SHA"]
    release.preflight(head, dict(commit=run["head_sha"], tag=tag))
    plan = stage(last, tag, run["head_sha"], key, root)
    release.run(datetime.now(timezone.utc), plan, head, True)


if __name__ == "__main__":
    task, = sys.argv[1:]
    tmp = Path(os.environ["RUNNER_TEMP"])
    if task == "request":
        prepare(tmp)
    elif task == "lookup":
        found = lookup(tmp)
        if found:
            cycle.emit(request=found[-1])
    elif task == "receipt":
        result = cycle.receipt(os.environ["REQUEST_ID"])
        if result:
            os.umask(0o077)
            with (tmp / "receipt.json").open("x") as stream:
                json.dump(result, stream)
            cycle.emit(ready="true")
    elif task == "publish":
        publish(tmp)
    else:
        raise SystemExit("Unknown task")
