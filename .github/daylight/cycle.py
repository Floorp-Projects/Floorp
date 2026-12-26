# SPDX-License-Identifier: MPL-2.0
"""Admission, same-run artifact provenance and scheduled Daylight assembly."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from datetime import datetime, timezone

import fortnight as release
import full_mar
from check import REPO, require

WORKFLOW = ".github/workflows/daylight-cycle.yml"
INPUTS = {"windows": "daylight-windows-unsigned", "macos": "daylight-macos-unsigned",
          "linux": full_mar.FILES["linux"][0], "linux_tools": full_mar.EXTRA["linux"][0]}
CANDIDATE = "daylight-mar-candidate"



def emit(**kwargs):
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for key, value in kwargs.items():
            require("\n" not in str(value) and "\r" not in str(value), "Bad output")
            print(f"{key}={value}", file=out)


def sequence(previous, base):
    old = release.version(previous)
    new = release.version("v" + base + "-daylight.1")
    require(new[:3] >= old[:3], "Base version decreased")
    value = old[3] + 1 if old[:3] == new[:3] else 1
    require(value <= 65535, "Daylight sequence exhausted")
    return str(value)


def receipt(key):
    executor = os.environ["REVISION"]
    repo = "Floorp-Projects/" + os.environ["RECEIPT_REPO"]
    require(re.fullmatch(r"Floorp-Projects/[A-Za-z0-9_-]+", repo) and
            hashlib.sha256(executor.encode()).hexdigest() == os.environ["EXECUTOR"],
            "Wrong receipt source")
    require(re.fullmatch("[a-f0-9]{40}", executor) and re.fullmatch("[a-f0-9]{64}", key),
            "Invalid executor or request")
    require(os.environ.get("RECEIPT_READER"), "Missing private receipt reader")
    name = "daylight-mar-" + key
    path = f"repos/{repo}/commits/{executor}/check-runs?filter=all&check_name={name}"
    # This capability must only read checks on the dedicated private repository.
    data = json.loads(subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", path],
        env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
             "GH_TOKEN": os.environ["RECEIPT_READER"]}, stderr=subprocess.DEVNULL))
    if data["total_count"] == 0 and not data["check_runs"]:
        return None
    require(data["total_count"] == 1, "Ambiguous private receipt")
    item, = data["check_runs"]
    require(item["head_sha"] == executor and item["app"]["id"] == 15368 and
            item["name"] == name and item["conclusion"] == "success" and
            item["status"] == "completed", "Untrusted receipt")
    result = json.loads(item["output"]["summary"])
    require(result["request"] == key and result["actor"] in {"73892113","50088655","56744841"}
            and result["run"] == item["external_id"] and result["run"].isdigit(),
            "Receipt authorization mismatch")
    return result


def validate_run(run, rid, sha, *, finished):
    require(run["id"] == rid and run["repository"]["id"] == 437505831 and
            run["head_repository"]["id"] == 437505831 and run["event"] == "schedule"
            and run["path"] == WORKFLOW and run["run_attempt"] == 1
            and run["head_branch"] == "main" and run["head_sha"] == sha
            and re.fullmatch("[a-f0-9]{40}", sha), "Wrong scheduled producer")
    expected = ("completed", "success") if finished else ("in_progress", None)
    require((run["status"], run["conclusion"]) == expected, "Unexpected producer state")


def current():
    rid = int(os.environ["GITHUB_RUN_ID"])
    run = release.api(f"actions/runs/{rid}")
    validate_run(run, rid, os.environ["GITHUB_SHA"], finished=False)
    return run


def artifacts(run):
    page = release.api(f"actions/runs/{run['id']}/artifacts?per_page=100")
    entries = {a["name"]: a for a in page["artifacts"]}
    require(len(entries) == len(page["artifacts"]) == page["total_count"], "Ambiguous artifact list")
    return entries


def exact(run, entries, name):
    aid = entries[name]["id"]
    a = release.api(f"actions/artifacts/{aid}")
    require(type(aid) is int and aid > 0 and a["id"] == aid and a["name"] == name
            and a["workflow_run"]["id"] == run["id"]
            and a["workflow_run"]["head_sha"] == run["head_sha"]
            and a["expired"] is False and a["size_in_bytes"] > 0
            and re.fullmatch("sha256:[a-f0-9]{64}", a["digest"])
            and a["digest"] == entries[name]["digest"], "Artifact mismatch")
    return a


def previous_build(due):
    # Reserve once per release interval, including a failed or interrupted build.
    runs = []
    for number in range(1, 11):
        page = release.api("actions/workflows/daylight-cycle.yml/runs?event=schedule"
                           f"&created=%3E%3D{due.strftime('%Y-%m-%d')}&per_page=100&page={number}")
        runs.extend(page["workflow_runs"])
        if len(runs) >= page["total_count"] or len(page["workflow_runs"]) < 100:
            break
    require(page["total_count"] == len(runs) == len({r["id"] for r in runs}),
            "Incomplete cycle history")
    matches = []
    for run in runs:
        if (str(run["id"]) == os.environ.get("GITHUB_RUN_ID") or
                datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")) < due):
            continue
        jobs = release.api(f"actions/runs/{run['id']}/attempts/1/jobs?per_page=100")
        require(jobs["total_count"] == len(jobs["jobs"]), "Incomplete job history")
        if any(j["name"] == "reserve" and j["conclusion"] == "success" for j in jobs["jobs"]):
            matches.append(run)
    require(len(matches) <= 1, "Multiple cycles for this release")
    return matches[0] if matches else None


def plan():
    last, due = release.previous()
    base = json.loads(Path("package.json").read_bytes())["version"]
    seq = sequence(last["tag_name"], base)
    print("Earliest build:", due.isoformat(), "Next Daylight:", base, seq)
    if os.getenv("GITHUB_EVENT_NAME") != "schedule" or datetime.now(timezone.utc) < due:
        return
    require(not json.loads(release.APPROVAL.read_bytes()), "Manual promotion plan present")
    run = current()
    if datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")) < due:
        return
    if previous_build(due):
        print("Already reserved. Inspect the first run before any recovery.")
        return
    release.preflight(run["head_sha"], {"commit": run["head_sha"], "tag": f"v{base}-daylight.{seq}"})
    emit(sequence=seq, previous=last["id"], version=f"{base}-daylight.{seq}")


def pins():
    run = current()
    entries = artifacts(run)
    values = {}
    for key, name in INPUTS.items():
        a = exact(run, entries, name)
        values[key] = {"run": run["id"], "id": a["id"], "digest": a["digest"]}
    require(len({x["id"] for x in values.values()}) == 4, "Reused input")
    return dict(product_commit=run["head_sha"], sequence=os.environ["SEQUENCE"], inputs=values)


def gate():
    run = current()
    target = os.environ["TARGET"]
    require(target in ("windows", "macos"), "Wrong signing platform")
    a = exact(run, artifacts(run), INPUTS[target])
    require(str(a["id"]) == os.environ["ARTIFACT"] and
            a["digest"] == "sha256:" + os.environ["DIGEST"], "Wrong signing input")
    head = release.api("branches/main")["commit"]["sha"]
    tag = "v" + os.environ["MACHINE_VERSION"]
    release.version(tag)
    release.preflight(head, {"commit": run["head_sha"], "tag": tag})
    if head != run["head_sha"]:
        diff = release.api(f"compare/{run['head_sha']}...{head}")["files"]
        require(len(diff) < 300 and not any(
            f.get(key, "").startswith((".github/daylight/", ".github/workflows/daylight-", "package.json"))
            for f in diff for key in ("filename", "previous_filename")), "Signing controls changed")


def collect():
    root = Path(os.environ["RUNNER_TEMP"]) / "daylight-mar"
    root.mkdir()
    payload = root / "payload"
    payload.mkdir()
    pin = pins()
    require(pin == json.loads(os.environ["BUILD_PIN"]), "Unsigned pin changed")
    run = current()
    entries = artifacts(run)
    sources = {}
    for target, (name, filename) in full_mar.FILES.items():
        a = exact(run, entries, name)
        row = dict(run=run["id"], installer=full_mar.extract(a, run, {filename}, payload))
        if target in full_mar.EXTRA:
            companion, files = full_mar.EXTRA[target]
            row["companion"] = full_mar.extract(exact(run, entries, companion), run, files,
                                                root / "companions")
        sources[target] = row
    (root / "sources.json").write_text(json.dumps(sources))


if __name__ == "__main__":
    task, = sys.argv[1:]
    if task == "plan":
        plan()
    elif task == "reserve":
        require(receipt("0" * 64) is None, "Unexpected receipt")
    elif task == "pins":
        pin = pins()
        emit(build=json.dumps(pin, separators=(",", ":")))
        for platform in ("windows", "macos"):
            item = pin["inputs"][platform]
            emit(**{platform: item["id"], platform + "_sha": item["digest"][7:]})
    elif task == "collect":
        collect()
    elif task == "pack":
        require("GH_TOKEN" not in os.environ, "No credentials during packaging")
        full_mar.pack(Path(os.environ["RUNNER_TEMP"]) / "daylight-mar",
                      scheduled_pin=json.loads(os.environ["BUILD_PIN"]))
    else:
        raise SystemExit("Unknown operation")
