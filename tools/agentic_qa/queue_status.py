# SPDX-License-Identifier: MPL-2.0
"""Reuse one protected PR observation on the same tree in the single-entry main queue."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from cases import require
from contract import canonical, check_plan, digest, positive, read_json
from pr_build import REPOSITORY, current_main, github_api
import transport


CONTEXT = {"shadow": "Floorp / Agentic QA (shadow)", "enforce": "Floorp / Agentic QA"}
RUNS = f"https://github.com/{REPOSITORY}/actions/runs/"
CI = ".github/workflows/colocated_runner_test.yml"
PR_QA = ".github/workflows/agentic_qa_pr.yml"
SHA = r"[a-f0-9]{40}"
REPORT_LIMIT = 24 * 1024**2


def gh(*args):
    return subprocess.run(["gh", "api", "--hostname", "github.com", *args], capture_output=True,
                          check=True, timeout=45).stdout


def candidate(source, base):
    require(source["event"] == "merge_group" and source["path"] == CI
            and source["repository"]["full_name"] == source["head_repository"]["full_name"] == REPOSITORY
            and source["repository"]["id"] == source["head_repository"]["id"]
            and source["status"] == "completed" and positive(source["id"]) and positive(source["run_attempt"])
            and re.fullmatch(SHA, source["head_sha"]) and re.fullmatch(SHA, base)
            and source["head_sha"] != base, "Wrong queue source")
    # For squash the suffix is the queue base, NOT the PR head. There
    # need not be any pull_requests in the workflow_run payload.
    match = re.fullmatch(r"gh-readonly-queue/main/pr-([1-9][0-9]{0,8})-" + base, source["head_branch"])
    require(match, "Unexpected main queue ref")
    return int(match[1])


def snapshot(source, base, number):
    queue = source["head_sha"]
    rules = github_api("rules/branches/main")
    rule, = [row["parameters"] for row in rules if row["type"] == "merge_queue"]
    require(rule["max_entries_to_build"] == rule["max_entries_to_merge"] == 1
            and rule["merge_method"] == "SQUASH" and current_main() == base, "Changed queue or main")
    commit = github_api("git/commits/" + queue)
    require(commit["sha"] == queue and [p["sha"] for p in commit["parents"]] == [base]
            and re.fullmatch(SHA, commit["tree"]["sha"]), "Wrong queue parent or tree")
    query = """query($number:Int!) {
      repository(owner:"Floorp-Projects",name:"Floorp") {
        pullRequest(number:$number) {
          state baseRefName headRefOid title body mergeQueueEntry { position headCommit { oid } }
        }
      }
    }"""
    result = json.loads(gh("graphql", "-f", "query=" + query, "-F", f"number={number}"))
    pr = result["data"]["repository"]["pullRequest"]
    entry = pr["mergeQueueEntry"]
    require(not result.get("errors") and pr["state"] == "OPEN" and pr["baseRefName"] == "main"
            and re.fullmatch(SHA, pr["headRefOid"]) and entry and entry["position"] == 1
            and entry["headCommit"]["oid"] == queue, "Changed queue entry")
    # package.yml checks out the PR head for QA. A synthetic PR merge
    # tree or a matching patch on a different base is insufficient.
    built = github_api("git/commits/" + pr["headRefOid"])
    require(built["sha"] == pr["headRefOid"] and built["tree"]["sha"] == commit["tree"]["sha"],
            "The queued tree differs from the PR head")
    description = (pr["title"] or "") + "\n" + (pr["body"] or "")
    return dict(base=base, head=pr["headRefOid"], pr=number, tree=commit["tree"]["sha"],
                description_sha=hashlib.sha256(description.encode()).hexdigest())


def latest(head, mode):
    # GitHub returns newest first. Never search for an older green result,
    # or accept the other rollout's status when this context is absent.
    rows = github_api(f"commits/{head}/statuses?per_page=100")
    status = next((r for r in rows if r["context"] == CONTEXT[mode]), None)
    if status is None:
        return None
    require(status["creator"]["login"] == "github-actions[bot]" and status["creator"]["id"] == 41898282
            and positive(status["id"]), "Unexpected status issuer")
    if status["state"] == "pending":
        return None
    match = re.fullmatch(re.escape(RUNS) + "([1-9][0-9]*)", status["target_url"] or "")
    require(status["state"] == "success" and match, "No successful PR result")
    return status["id"], int(match[1])


def writer(run_id, base):
    run = github_api(f"actions/runs/{run_id}")
    require(run["id"] == run_id and run["event"] == "workflow_run" and run["path"] == PR_QA
            and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPOSITORY
            and run["head_branch"] == "main" and run["head_sha"] == base
            and positive(run["run_attempt"]), "Not a protected PR QA run on this base")
    if run["status"] == "in_progress":
        return None  # The status post can precede the immutable receipt upload.
    require(run["status"] == "completed" and run["conclusion"] == "success", "Unsuccessful status writer")
    return run["run_attempt"]


def artifact(items, run, base, name, root, limit, filename=None):
    item, = [a for a in items if a["name"] == name]
    require(positive(item["id"]) and not item["expired"] and item["workflow_run"]["id"] == run
            and item["workflow_run"]["head_sha"] == base and positive(item["size_in_bytes"])
            and item["size_in_bytes"] <= limit and re.fullmatch("sha256:[a-f0-9]{64}", item["digest"]),
            "Unverifiable controller artifact")
    archive = root / (name + ".zip")
    transport.download(f"actions/artifacts/{item['id']}/zip", archive, item["digest"][7:], limit)
    require(archive.stat().st_size == item["size_in_bytes"], "Changed controller archive")
    transport.unpack(archive, root, limit, filename)
    return item["id"]


def current_review(record):
    import controller
    import mira_audit
    number, base, head = (record[k] for k in ("pr", "base", "head"))
    pr = github_api(f"pulls/{number}")
    changes = controller.pr_changes(number, pr)
    review = mira_audit.verify(number, base, head, changes, github_api)
    require(review == record["review_id"], "Superseded offline review")
    row = github_api(f"pulls/{number}/reviews/{review}")
    prefix = mira_audit.header(number, base, head, changes, "Passed") + "DAYLIGHT_SCOPE=UNAFFECTED\n<pre>"
    require(row["id"] == review and row["body"].replace("\r\n", "\n").startswith(prefix)
            and mira_audit.signed_design(row, number, base, head, changes, pr, github_api) == record["design"],
            "Offline review no longer matches")


def evidence(identity, mode, status_id, run, attempt, root):
    items = github_api(f"actions/runs/{run}/artifacts?per_page=100")
    require(len(items["artifacts"]) == items["total_count"], "Partial artifact inventory")
    suffix = f"{run}-{attempt}"
    artifact(items["artifacts"], run, identity["base"], "qa-status-" + suffix, root, 16384, "receipt.json")
    receipt = read_json(root / "receipt.json", 8192)
    expected = dict(identity, schema=1, mode=mode, run=run, attempt=attempt, status_id=status_id)
    if receipt["verdict"] == "offline-qa":
        from design_schema import INFRASTRUCTURE
        identifier = artifact(items["artifacts"], run, identity["base"], "qa-plan-" + suffix,
                              root, 16384, "offline.json")
        record = read_json(root / "offline.json", 16384)
        proof = record["measurement"]
        require(record["mode"] == "offline-qa" and positive(record["review_id"])
                and positive(record["source_run"]) and positive(proof["artifact"])
                and positive(proof["run"]) and positive(proof["attempt"])
                and proof["tree"] == identity["tree"]
                and record["design"] == dict(scope="offline-qa", infrastructure=list(INFRASTRUCTURE))
                and all(record[k] == expected[k] for k in ("base", "head", "pr", "description_sha", "run", "attempt")),
                "Unbound offline QA result")
        current_review(record)
        from infra_evidence import collect
        require(canonical(collect(identity["pr"], identity["base"], identity["head"])) == canonical(proof),
                "Superseded offline measurements")
        expected.update(verdict="offline-qa", plan_sha=digest(record), verdict_id=identifier)
    elif receipt["verdict"] == "exempt":
        expected.update(verdict="exempt", plan_sha="", verdict_id=0)
    else:
        require(receipt["verdict"] == "pass", "Invalid verdict")
        verdict_id = artifact(items["artifacts"], run, identity["base"], "qa-verdict-" + suffix,
                              root, 3 * REPORT_LIMIT)
        plan = read_json(root / "plan.json")
        check_plan(plan, receipt["plan_sha"], run, attempt)
        description = plan["change"]["description"]
        require(plan["mode"] == "pr" and plan["pr"] == identity["pr"] and "feedback" in plan
                and plan["base"] == identity["base"] and plan["head"] == identity["head"]
                and hashlib.sha256(description.encode()).hexdigest() == identity["description_sha"],
                "Plan belongs to another PR or design")
        verdict = read_json(root / "verdict.json", REPORT_LIMIT)
        verified = read_json(root / "verified.json", REPORT_LIMIT)
        observation = read_json(root / "observations.json", REPORT_LIMIT)
        require(observation["findings"] == [] and set(observation["visual"]) == set(plan["candidates"])
                and canonical(verdict) == canonical(dict(verified, verdict="pass", plan=digest(plan),
                     observer=observation["session"], observation_sha=digest(observation))), "Changed verdict")
        expected.update(verdict="pass", plan_sha=digest(plan), verdict_id=verdict_id)
    require(canonical(expected) == canonical(receipt), "Receipt does not bind the current queue tree and status")


def verify(source, base, number, mode):
    require(source["conclusion"] == "success", "Queue CI did not succeed")
    identity = snapshot(source, base, number)
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        status = latest(identity["head"], mode)
        if status:
            status_id, run = status
            attempt = writer(run, base)
            if attempt:
                break
        time.sleep(15)
    else:
        raise ValueError("Timed out waiting for protected status")
    with tempfile.TemporaryDirectory() as tmp:
        evidence(identity, mode, status_id, run, attempt, Path(tmp))
    require(snapshot(source, base, number) == identity and writer(run, base) == attempt
            and latest(identity["head"], mode) == status, "Stale queue evidence")


def main():
    env = os.environ
    mode, base = env["QA_ROLLOUT"], env["GITHUB_SHA"]
    require(mode in CONTEXT and env["GITHUB_EVENT_NAME"] == "workflow_run"
            and env["GITHUB_REPOSITORY"] == REPOSITORY and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_REF_PROTECTED"] == "true", "Expected protected main")
    event = read_json(Path(env["GITHUB_EVENT_PATH"]), 4 * 1024**2)
    source = event["workflow_run"]
    require(event["action"] == "completed", "Expected completed CI")
    number = candidate(source, base)
    state = "failure"
    try:
        verify(source, base, number, mode)
        state = "success"
    finally:
        label = "Verified single queued tree" if state == "success" else "No verified PR result for this queued tree"
        gh(f"repos/{REPOSITORY}/statuses/{source['head_sha']}", "-f", "state=" + state,
           "-f", "context=" + CONTEXT[mode], "-f", "description=" + label,
           "-f", "target_url=" + RUNS + env["GITHUB_RUN_ID"])


if __name__ == "__main__":
    main()
