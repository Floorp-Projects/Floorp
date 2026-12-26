# SPDX-License-Identifier: MPL-2.0
"""Bind one scheduled release to a member-approved detached MAR receipt."""
import base64
import io
from datetime import datetime, timedelta, timezone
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
import urllib.parse
import urllib.request

import cycle
import fortnight as release
import full_mar
import release_feed
import update_feed
from check import PINS, REPO, require

CERT = Path(__file__).resolve().parents[1] / "patches/floorp-runtime/daylight/floorp-daylight-primary.der"
METADATA = "candidate-metadata.json"
REQUEST = "daylight-request-id"

RECORD_SCHEMA = "floorp-daylight-delivery-record-v1"


def plan_record(plan, feed):
    require(type(plan) is dict and type(feed) is dict, "Invalid delivery record input")
    return {
        "schema": RECORD_SCHEMA,
        "release_plan": plan,
        "update_feed": feed,
    }


def split_plan_record(record):
    require(type(record) is dict, "Invalid delivery record")
    if record.get("schema") != RECORD_SCHEMA:
        require(type(record.get("release")) is int, "Invalid delivery record")
        return record, None
    require(set(record) == {"schema", "release_plan", "update_feed"} and
            type(record["release_plan"]) is dict and type(record["update_feed"]) is dict and
            record["update_feed"].get("schema") == update_feed.SCHEMA,
            "Invalid delivery record")
    return record["release_plan"], record["update_feed"]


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


def automatic_feed(plan, feed):
    """Return the approved canonical release-feed bytes, or None for a historical six-asset record."""
    require(type(plan) is dict and type(feed) is dict, "Invalid approved release feed")
    update_feed.validate(feed)
    require(plan.get("tag") == feed.get("tag"), "Delivery record tag mismatch")
    files = plan.get("files")
    require(type(files) is dict, "Invalid approved release inventory")
    if files.keys() == release.FILES:
        return None
    require(files.keys() == release.FILES | {release_feed.ASSET},
            "Automatic release requires exactly six product assets and daylight-update-feed.json")
    products = {name: files[name] for name in release.FILES}
    raw = release_feed.build(plan["release"], plan["commit"], products, feed)
    row = files[release_feed.ASSET]
    require(type(row) is list and len(row) == 3 and type(row[0]) is int and row[0] > 0 and
            row[1] == len(raw) and row[2] == "sha256:" + sha(raw),
            "Approved release feed asset does not match the delivery record")
    return raw


def trusted_proof_run(run):
    try:
        return (
            run["status"] == "completed" and run["conclusion"] == "success" and
            run["event"] == "schedule" and run["path"] == ".github/workflows/daylight-deliver.yml" and
            run["workflow_id"] == 461347241 and run["run_attempt"] == 1 and
            run["repository"]["id"] == run["head_repository"]["id"] == 437505831 and
            run["head_branch"] == "main" and re.fullmatch(r"[0-9a-f]{40}", run["head_sha"])
        )
    except (KeyError, TypeError):
        return False


def proof_status(plan, raw):
    release_feed.validate(raw)
    expected_size = len(raw)
    expected_digest = "sha256:" + sha(raw)
    name = release_feed.proof_name(plan["release"])
    page = release.api(f"actions/artifacts?name={name}&per_page=100")
    require(page["total_count"] == len(page["artifacts"]), "Incomplete proof inventory")
    current = []
    expired = False
    for item in page["artifacts"]:
        require(item.get("name") == name, "Unexpected proof artifact")
        try:
            run_id = int(item["workflow_run"]["id"])
        except (KeyError, TypeError, ValueError):
            continue
        run = release.api(f"actions/runs/{run_id}")
        if not trusted_proof_run(run):
            continue
        require(item.get("digest") == expected_digest and item.get("size_in_bytes") == expected_size,
                "Conflicting Daylight feed proof")
        if item.get("expired"):
            expired = True
        else:
            current.append(item)
    require(len(current) <= 1, "Ambiguous Daylight feed proof")
    if current:
        return "current"
    if expired:
        return "expired"
    return "missing"


def record_proof_state(record):
    plan, feed = split_plan_record(record)
    if feed is None:
        return "none"
    raw = automatic_feed(plan, feed)
    if raw is None:
        return "unapproved"
    return proof_status(plan, raw)


def download_public_feed(tag, *, opener=None):
    release.version(tag)
    asset = urllib.parse.quote(release_feed.ASSET, safe="")
    token = urllib.parse.quote(tag, safe="")
    url = f"https://github.com/{REPO}/releases/download/{token}/{asset}"
    request = urllib.request.Request(
        url, headers={"User-Agent": "Floorp-Daylight-release-feed-verifier/1.0"}
    )
    opener = opener or urllib.request.urlopen
    with opener(request, timeout=30) as response:
        status = getattr(response, "status", 200)
        raw = response.read(release_feed.LIMIT + 1)
    require(status == 200, "Public release feed download failed")
    require(len(raw) <= release_feed.LIMIT, "Public release feed exceeds 64 KiB")
    return raw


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
    return ("Experimental Daylight build. Update offers are limited to platforms with verified "
             "compatible signed MARs. Apple platform passkeys are temporarily unavailable on macOS.\n\n" +
             "Daylight approval `" + key + "` for `" + commit + "`\n\n" +
             "\n".join(f"- `{name}` {digest}" for name, (_, digest) in sorted(files.items())))


def reconcile(tmp, last):
    # A release owner can edit notes even on immutable releases. Recover the
    # reviewed plan from the delivery run, indexed by numeric release ID.
    name = f"daylight-plan-{int(last['id'])}"
    page = release.api(f"actions/artifacts?name={name}&per_page=100")
    require(page["total_count"] == len(page["artifacts"]), "Incomplete plan inventory")
    verified = None
    for item in page["artifacts"]:
        if item["expired"]:
            continue
        producer = item["workflow_run"]
        run = release.api(f"actions/runs/{int(producer['id'])}")
        if run["event"] != "schedule" or run["path"] != ".github/workflows/daylight-deliver.yml":
            continue
        require(run["id"] == producer["id"] and run["run_attempt"] == 1 and
                run["repository"]["id"] == run["head_repository"]["id"] == 437505831 and
                run["head_branch"] == "main", "Untrusted delivery plan")
        artifact = cycle.exact(run, {name: item}, name)
        folder = tmp / ("review-" + str(artifact["id"]))
        full_mar.extract(artifact, run, {"plan.json"}, folder)
        record = json.loads((folder / "plan.json").read_bytes())
        plan, _feed = split_plan_record(record)
        require(plan["release"] == last["id"] and (not verified or verified == record),
                "Conflicting delivery records")
        verified = record
    if verified:
        plan, _feed = split_plan_record(verified)
        prior = release.api(f"releases/{int(plan['previous'])}")
        require(prior["prerelease"] and prior["immutable"] and
                release.proposal(prior, last, published=True, optional_feed=True) == plan,
                "Published release differs from the delivery record")
        release.check_public(prior, plan, optional_feed=True)
        require(release.stable()[0] != last["id"], "Daylight became Latest")
    elif "Daylight approval `" in (last.get("body") or ""):
        raise ValueError("Missing delivery record during recovery window")
    return verified


def lookup(tmp):
    last, due = release.previous()
    now = datetime.now(timezone.utc)
    record = None
    if now < due - timedelta(days=13):
        record = reconcile(tmp, last)
    if now < due:
        if record:
            state = record_proof_state(record)
            recovery = state if state in {"missing", "expired"} else None
            return {"recovery": recovery, "proof_state": state}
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


def stage(last, tag, commit, key, root, feed):
    files = inventory(root)
    update_feed.validate(feed)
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
    release_id = int(draft["id"])
    feed_bytes = release_feed.build(release_id, commit, files, feed)
    expected = dict(files)
    expected[release_feed.ASSET] = [len(feed_bytes), "sha256:" + sha(feed_bytes)]
    path = f"releases/{release_id}"

    def upload(name, stream, size, content_type):
        connection = http.client.HTTPSConnection("uploads.github.com", timeout=300)
        try:
            asset = urllib.parse.quote(name, safe="")
            connection.request("POST", f"/repos/{REPO}/{path}/assets?name={asset}", stream,
                               {"Authorization": "Bearer " + os.environ["GH_TOKEN"],
                                "Content-Type": content_type,
                                "Content-Length": str(size)})
            require(connection.getresponse().status == 201, "Asset upload failed")
        finally:
            connection.close()

    for name in [*files, release_feed.ASSET, None]:
        draft = release.api(path)
        require(all(draft[k] == v for k, v in fields.items()), "Foreign draft")
        existing = {a["name"]: [a["size"], a["digest"]] for a in draft["assets"]}
        require(len(existing) == len(draft["assets"]) and
                all(expected.get(k) == v for k, v in existing.items()), "Unexpected asset")
        if name and name not in existing:
            if name == release_feed.ASSET:
                upload(name, io.BytesIO(feed_bytes), len(feed_bytes), "application/json")
            else:
                with (root / name).open("rb") as stream:
                    upload(name, stream, files[name][0], "application/octet-stream")
    return release.proposal(last, draft, feed_asset=True)


def prepare_draft(tmp):
    found = lookup(tmp)
    require(type(found) is tuple, "No approved Daylight candidate is due")
    last, run, artifact, key = found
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
    feed = update_feed.build(json.loads((root / METADATA).read_bytes()), tag, root)
    plan = stage(last, tag, run["head_sha"], key, root, feed)
    (tmp / "plan.json").write_bytes(canonical(plan_record(plan, feed)))
    cycle.emit(release=plan["release"])


def feed_preflight():
    expected = dict(
        GITHUB_REPOSITORY=REPO,
        GITHUB_REPOSITORY_ID="437505831",
        GITHUB_REF="refs/heads/main",
        GITHUB_REF_PROTECTED="true",
        GITHUB_EVENT_NAME="schedule",
        GITHUB_RUN_ATTEMPT="1",
        GITHUB_WORKFLOW_REF=REPO + "/.github/workflows/daylight-deliver.yml@refs/heads/main",
    )
    require(all(os.getenv(key) == value for key, value in expected.items()),
            "Protected schedule only")
    head = os.environ.get("GITHUB_SHA", "")
    require(re.fullmatch("[0-9a-f]{40}", head), "Missing workflow revision")
    require(release.api("branches/main")["commit"]["sha"] == head, "Stale workflow revision")
    for workflow in ("package_and_publish_release.yml", "publish_release.yml", "package.yml"):
        runs = release.api(f"actions/workflows/{workflow}/runs?exclude_pull_requests=true&per_page=100")
        require(all(row["status"] == "completed" for row in runs["workflow_runs"]),
                "Stable has priority")


def publish_proof(tmp):
    last, due = release.previous()
    require(datetime.now(timezone.utc) < due - timedelta(days=13),
            "Outside the Daylight proof recovery window")
    feed_preflight()
    record = reconcile(tmp, last)
    require(record, "Missing approved delivery record")
    plan, feed = split_plan_record(record)
    require(feed is not None, "Approved delivery record has no update feed")
    raw = automatic_feed(plan, feed)
    require(raw is not None,
            "Approved release has no immutable daylight-update-feed.json asset; no backfill")
    state = proof_status(plan, raw)
    digest = sha(raw)
    if state == "current":
        cycle.emit(proof_needed="false", proof_state=state, proof_digest=digest)
        print("Current Daylight feed proof already exists")
        return
    require(state in {"missing", "expired"}, "Unexpected proof state")
    require(download_public_feed(plan["tag"]) == raw,
            "Public immutable release feed differs from the approved delivery record")
    path = tmp / release_feed.proof_name(plan["release"])
    require(not path.is_symlink(), "Unsafe proof output path")
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        require(path.read_bytes() == raw, "Existing proof output differs")
    else:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(raw)
    cycle.emit(proof_needed="true", proof_state=state, proof_digest=digest, proof_path=str(path))
    print("Prepared exact Daylight feed proof", state)


if __name__ == "__main__":
    task, = sys.argv[1:]
    tmp = Path(os.environ["RUNNER_TEMP"])
    if task == "request":
        prepare(tmp)
    elif task == "lookup":
        found = lookup(tmp)
        if type(found) is dict:
            cycle.emit(update_recovery="true" if found["recovery"] else "false",
                       proof_state=found["proof_state"])
        elif found:
            cycle.emit(request=found[-1], update_recovery="false", proof_state="none")
        else:
            cycle.emit(update_recovery="false", proof_state="none")
    elif task == "receipt":
        result = cycle.receipt(os.environ["REQUEST_ID"])
        if result:
            os.umask(0o077)
            with (tmp / "receipt.json").open("x") as stream:
                json.dump(result, stream)
            cycle.emit(ready="true")
    elif task == "stage":
        prepare_draft(tmp)
    elif task == "publish":
        record = json.loads((tmp / "plan.json").read_bytes())
        plan, _feed = split_plan_record(record)
        require(not json.loads(release.APPROVAL.read_bytes()), "Manual plan present")
        release.run(datetime.now(timezone.utc), plan, os.environ["GITHUB_SHA"], True, feed_asset=True)
        cycle.emit(published="true")
    elif task == "proof":
        publish_proof(tmp)
    else:
        raise SystemExit("Unknown task")
