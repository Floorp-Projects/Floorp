# SPDX-License-Identifier: MPL-2.0
"""Promote one reviewed Daylight draft. Never create, replace or sign assets."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = "Floorp-Projects/Floorp"
APPROVAL = Path(__file__).with_name("publication.json")
TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-daylight\.([1-9][0-9]{0,4})")
FILES = {"floorp-daylight-" + suffix for suffix in (
    "linux-x86_64.tar.xz", "macOS-universal.dmg", "windows-x86_64.installer.exe",
    "linux-full.mar", "mac-full.mar", "windows-full.mar",
)}
FEED_ASSET = "daylight-update-feed.json"
STABLE_WORKFLOWS = ("package_and_publish_release.yml", "publish_release.yml", "package.yml")
ACTIVE_RUNS = ("in_progress", "queued", "requested", "waiting", "pending")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def api(path, body=None):
    args = ["gh", "api", "--hostname", "github.com", f"repos/{REPO}/{path}"]
    if body is not None:
        args += ["--method", "PATCH", "--input", "-"]
    return json.loads(subprocess.check_output(
        args, input=json.dumps(body).encode() if body else None
    ))


def version(tag):
    match = TAG.fullmatch(tag)
    check(match and int(match[4]) <= 65535, "Unexpected Daylight version")
    return tuple(map(int, match.groups()))


def previous():
    # Drafts are interleaved with releases. Creation order is not publication order.
    history = []
    for page in range(1, 101):
        rows = api(f"releases?per_page=100&page={page}")
        for row in rows:
            if not row["draft"] and "-daylight." in row["tag_name"]:
                version(row["tag_name"])
                check(row["prerelease"] and row["immutable"], "Unexpected Daylight history")
                history.append(row)
        if len(rows) < 100:
            break
    else:
        raise ValueError("Incomplete release history")
    last = max(history, key=lambda r: r["published_at"])
    check(all(version(r["tag_name"]) <= version(last["tag_name"]) for r in history),
          "Daylight history regressed")
    due = datetime.fromisoformat(last["published_at"].replace("Z", "+00:00")) + timedelta(days=14)
    return last, due


def inventory(release, *, feed_asset=False, optional_feed=False):
    check(not (feed_asset and optional_feed), "Conflicting feed asset modes")
    allowed = set(FILES)
    if feed_asset or optional_feed:
        allowed.add(FEED_ASSET)
    files = {}
    for asset in release["assets"]:
        name = asset["name"]
        check(name in allowed and name not in files and asset["state"] == "uploaded"
              and asset["size"] > 0 and re.fullmatch("sha256:[a-f0-9]{64}", asset["digest"] or ""),
              "Unexpected or incomplete asset")
        files[name] = [asset["id"], asset["size"], asset["digest"]]
    if feed_asset:
        check(files.keys() == allowed, "Require all six Daylight assets and the release feed")
    elif optional_feed:
        check(files.keys() in (FILES, allowed), "Require all six Daylight assets")
    else:
        check(files.keys() == FILES, "Require all six Daylight assets")
    return files


def proposal(last, draft, *, published=False, feed_asset=False, optional_feed=False):
    tag = draft["tag_name"]
    check(version(tag) > version(last["tag_name"]), "Stale Daylight version")
    check(draft["draft"] is (not published) and draft["prerelease"] and draft["id"] != last["id"]
          and draft["name"] == "Floorp Daylight " + tag[1:] and draft["body"]
          and re.fullmatch("[0-9a-f]{40}", draft["target_commitish"]), "Invalid prerelease draft")
    return dict(previous=last["id"], release=draft["id"], tag=tag,
                commit=draft["target_commitish"],
                files=inventory(draft, feed_asset=feed_asset, optional_feed=optional_feed),
                notes_sha256=hashlib.sha256(draft["body"].encode()).hexdigest())


def verify_downloads(files):
    for asset_id, size, digest in files.values():
        with tempfile.TemporaryFile() as f:
            subprocess.run(["gh", "api", "--hostname", "github.com", "-H",
                            "Accept: application/octet-stream",
                            f"repos/{REPO}/releases/assets/{asset_id}"],
                           stdout=f, stderr=subprocess.DEVNULL, check=True)
            check(f.tell() == size, "Download size mismatch")
            f.seek(0)
            check("sha256:" + hashlib.file_digest(f, "sha256").hexdigest() == digest,
                  "Download digest mismatch")


def stable():
    release = api("releases/latest")
    check(not release["prerelease"] and "-daylight." not in release["tag_name"], "Unexpected Latest")
    return release["id"], release["tag_name"], sorted(
        (f["id"], f["name"], f["digest"]) for f in release["assets"]
    )


def active_workflow(workflow):
    query = "exclude_pull_requests=true"
    recent = api(f"actions/workflows/{workflow}/runs?{query}&per_page=100")
    if any(row["status"] != "completed" for row in recent["workflow_runs"]):
        return True
    for status in ACTIVE_RUNS:
        runs = api(f"actions/workflows/{workflow}/runs?{query}&status={status}&per_page=1")
        if runs["workflow_runs"]:
            return True
    return False


def preflight(head, plan):
    check(api("branches/main")["commit"]["sha"] == head, "Stale workflow revision")
    for workflow in STABLE_WORKFLOWS:
        check(not active_workflow(workflow), "Stable has priority")
    check(not api("git/matching-refs/tags/" + plan["tag"]), "Tag already exists")
    check(api(f"compare/{plan['commit']}...{head}")["status"] in ("ahead", "identical"),
          "Target must be on main")


def check_public(last, plan, *, feed_asset=False, optional_feed=False):
    result = api("releases/tags/" + plan["tag"])
    check(result["immutable"] and proposal(last, result, published=True,
                                           feed_asset=feed_asset, optional_feed=optional_feed) == plan
          and api("git/ref/tags/" + plan["tag"])["object"]["sha"] == plan["commit"],
          "Published metadata or assets changed. Inspect the release immediately.")


def run(now, plan, head, publish=False, *, feed_asset=False):
    last, due = previous()
    print("Previous:", last["tag_name"], "Earliest next publication:", due.isoformat())
    if plan and plan.get("release") == last["id"]:
        # A previous PATCH may have succeeded even if its response was lost.
        check(type(plan["previous"]) is int and plan["previous"] > 0, "Invalid predecessor")
        prior = api(f"releases/{plan['previous']}")
        check(not prior["draft"] and prior["prerelease"] and prior["immutable"], "Invalid history")
        check_public(prior, plan, feed_asset=feed_asset)
        stable()
        plan = None
    if not plan:
        check(now < due, "Daylight is due but no fresh publication.json is approved")
        return
    rid = plan["release"]
    check(type(rid) is int and rid > 0, "Invalid release ID")
    check(plan["previous"] == last["id"] and version(plan["tag"]) > version(last["tag_name"]),
          "Publication plan needs a fresh review")
    if now < due or not publish:
        if now >= due:
            return True
        return
    path = f"releases/{rid}"
    check(proposal(last, api(path), feed_asset=feed_asset) == plan,
          "Draft differs from reviewed publication.json")
    before = stable()
    preflight(head, plan)
    verify_downloads(plan["files"])
    check(previous() == (last, due) and stable() == before, "Release history changed")
    preflight(head, plan)
    check(proposal(last, api(path), feed_asset=feed_asset) == plan,
          "Draft changed during verification")
    written = api(path, {"draft": False, "prerelease": True, "make_latest": "false"})
    check(stable() == before and proposal(last, written, published=True, feed_asset=feed_asset) == plan,
          "Published metadata or Stable changed. Inspect the release immediately.")
    check_public(last, plan, feed_asset=feed_asset)
    print("Published", plan["tag"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--prepare", type=int)
    options.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    if args.prepare is not None:
        last, _ = previous()
        print(json.dumps(proposal(last, api(f"releases/{args.prepare}")), indent=2, sort_keys=True))
    else:
        if args.publish:
            expected = dict(GITHUB_REPOSITORY=REPO, GITHUB_REPOSITORY_ID="437505831",
                            GITHUB_REF="refs/heads/main", GITHUB_REF_PROTECTED="true",
                            GITHUB_EVENT_NAME="schedule", GITHUB_RUN_ATTEMPT="1")
            check(all(os.getenv(k) == v for k, v in expected.items()), "Protected schedule only")
        ready = run(datetime.now(timezone.utc), json.loads(APPROVAL.read_text()),
            os.getenv("GITHUB_SHA"), args.publish)
        if ready:
            print("Due. Draft verification requires write access.")
            if os.getenv("GITHUB_OUTPUT"):
                with open(os.environ["GITHUB_OUTPUT"], "a") as out:
                    print("ready=true", file=out)
