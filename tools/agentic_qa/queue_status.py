# SPDX-License-Identifier: MPL-2.0
"""Reuse one protected PR observation on the same tree in the single-entry main queue."""
import datetime
import hashlib
import sys
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from cases import require
from contract import (canonical, check_plan, commit_status_history, digest,
                      parse_legacy_waiting_marker, parse_waiting_marker, positive, read_json, waiting_marker_name,
                      waiting_record, waiting_transition_allowed)
from pr_build import REPOSITORY, WORKFLOW as PR_CANDIDATE, current_main, github_api
import transport


CONTEXT = {"shadow": "Floorp / Agentic QA (shadow)", "enforce": "Floorp / Agentic QA"}
RUNS = f"https://github.com/{REPOSITORY}/actions/runs/"
CI = ".github/workflows/colocated_runner_test.yml"
PR_QA = ".github/workflows/agentic_qa_pr.yml"
SHA = r"[a-f0-9]{40}"
REPORT_LIMIT = 24 * 1024**2
WAITING_LIMIT = 16384


class StaleRecovery(ValueError):
    """The evidence is bound to an old protected base and needs a fresh PR update."""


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
    rows = commit_status_history(github_api, head)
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
            and run["head_branch"] == "main" and positive(run["run_attempt"]),
            "Not a protected PR QA run on this base")
    if run["head_sha"] != base:
        raise StaleRecovery("stale backing QA binding")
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


def waiting_json(item, name):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        archive = root / (name + ".zip")
        transport.download(f"actions/artifacts/{item['id']}/zip", archive, item["digest"][7:], WAITING_LIMIT)
        require(archive.stat().st_size == item["size_in_bytes"], "Changed waiting evidence archive")
        transport.unpack(archive, root, WAITING_LIMIT, "waiting.json")
        return read_json(root / "waiting.json", WAITING_LIMIT)


def waiting_item(items, name, run, base, label):
    """Return verified metadata and payload for one named waiting artifact."""
    matches = [item for item in items if item["name"] == name]
    if not matches:
        return None
    require(len(matches) == 1, f"Duplicate {label}waiting evidence")
    item = matches[0]
    require(positive(item["id"]) and positive(item["size_in_bytes"]) and item["size_in_bytes"] <= WAITING_LIMIT
            and item["workflow_run"]["id"] == run and item["workflow_run"]["head_sha"] == base
            and re.fullmatch(r"sha256:[a-f0-9]{64}", item["digest"]), f"Unverifiable {label}waiting evidence")
    return item, waiting_json(item, name)


def waiting_artifact(items, expected):
    """Verify the exact immutable waiting artifact, when present and unexpired."""
    kind, run, attempt = expected["waiting_kind"], expected["run"], expected["attempt"]
    pr, waiting, base = expected["pr"], expected["waiting"], expected["base"]
    name = waiting_marker_name(kind, run, attempt, pr, waiting)
    found = waiting_item(items, name, run, base, "")
    if not found:
        return False
    item, payload = found
    if item["expired"]:
        return False
    require(canonical(payload) == canonical(expected), "Unbound waiting evidence")
    return True


def current_review(record):
    import controller
    import mira_audit
    number, base, head = (record[k] for k in ("pr", "base", "head"))
    pr = github_api(f"pulls/{number}")
    changes = controller.pr_changes(number, pr)
    review = mira_audit.verify(number, base, head, changes, github_api)
    require(review == record["review_id"], "Superseded offline review")
    row = github_api(f"pulls/{number}/reviews/{review}")
    protocol = record["design"].get("protocol")
    require(protocol is None or protocol in ("migration", "beta-update"), "Unknown Daylight test protocol")
    scope = "AUTOMATION" if protocol else "UNAFFECTED"
    prefix = mira_audit.header(number, base, head, changes, "Passed") + "DAYLIGHT_SCOPE=" + scope + "\n<pre>"
    require(row["id"] == review and row["body"].replace("\r\n", "\n").startswith(prefix)
            and mira_audit.signed_design(row, number, base, head, changes, pr, github_api) == record["design"],
            "Offline review no longer matches")
    if protocol:
        complete = controller.recovered_changes(changes, base, head)
        controller.automation_tree_binding(protocol, complete, base, head)
    return pr


def fresh_daylight(record, proof, automation):
    import controller
    from infra_evidence import collect
    require(type(proof) is dict and type(automation) is dict, "Missing pinned Daylight evidence")
    args = record["pr"], record["base"], record["head"]
    current = current_review(record)
    require(canonical(collect(*args)) == canonical(proof), "Superseded offline measurements")
    require(canonical(controller.collect_daylight_tests(*args, current, proof)) == canonical(automation),
            "Superseded Daylight test evidence")
    return current


def current_integration(source, base, number):
    endpoint = f"actions/workflows/{CI.split('/')[-1]}/runs?event=merge_group&head_sha={source['head_sha']}&per_page=100"
    listing = github_api(endpoint)
    rows = listing.get("workflow_runs")
    total = listing.get("total_count")
    require(type(rows) is list and positive(total) and total == len(rows) == 1,
            "Incomplete integration inventory")
    row = rows[0]
    require(type(row) is dict and row.get("id") == source["id"]
            and row.get("run_attempt") == source["run_attempt"]
            and row.get("head_sha") == source["head_sha"]
            and positive(row["repository"]["id"])
            and (row["repository"]["id"], row["head_repository"]["id"])
            == (source["repository"]["id"], source["head_repository"]["id"])
            and row.get("conclusion") == "success" and candidate(row, base) == number,
            "Superseded integration")


def validate_daylight(identity, record, proof, automation, queue_source):
    import controller
    require(type(automation) is dict and automation.get("schema") == 1
            and automation.get("workflow") == controller.daylight_scope.DAYLIGHT_TEST_WORKFLOW
            and automation.get("event") == "pull_request" and automation.get("tree") == identity["tree"]
            and positive(automation.get("run")) and positive(automation.get("attempt")),
            "Unbound Daylight test evidence")
    pr = fresh_daylight(record, proof, automation)
    args = identity["pr"], identity["base"], identity["head"]
    integration = dict(run=queue_source["id"], attempt=queue_source["run_attempt"], tree=identity["tree"])
    queued = controller.collect_daylight_tests(
        *args, pr, integration, event="merge_group", queue_sha=queue_source["head_sha"],
        queue_branch=queue_source["head_branch"], wait=True)
    require(queued.get("schema") == 1 and queued.get("event") == "merge_group"
            and queued.get("workflow") == controller.daylight_scope.DAYLIGHT_TEST_WORKFLOW
            and queued.get("tree") == identity["tree"]
            and positive(queued.get("run")) and positive(queued.get("attempt")),
            "Missing merge-group Daylight test evidence")
    pr = fresh_daylight(record, proof, automation)
    require(canonical(controller.collect_daylight_tests(
        *args, pr, integration, event="merge_group", queue_sha=queue_source["head_sha"],
        queue_branch=queue_source["head_branch"], wait=False)) == canonical(queued),
        "Superseded merge-group Daylight test evidence")
    current_integration(queue_source, identity["base"], identity["pr"])


def evidence(identity, mode, status_id, run, attempt, root, queue_source):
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
        design = plan["audit"].get("design", {})
        if type(design) is dict and design.get("protocol") is not None:
            record = dict(pr=identity["pr"], base=identity["base"], head=identity["head"],
                          review_id=plan["review_id"], design=design)
            validate_daylight(identity, record, plan["audit"].get("infrastructure"),
                              plan["audit"].get("daylight_tests"), queue_source)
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
        evidence(identity, mode, status_id, run, attempt, Path(tmp), source)
    require(snapshot(source, base, number) == identity and writer(run, base) == attempt
            and latest(identity["head"], mode) == status, "Stale queue evidence")


def unassigned(job):
    if not (job["name"] == "macos-integration" and job["labels"] == ["macos-26-intel"]
            and job["conclusion"] == "cancelled" and job["steps"] == []
            and not job["runner_name"] and not job["runner_id"] and positive(job["id"])):
        return False
    prefix = f"https://api.github.com/repos/{REPOSITORY}/check-runs/"
    check = re.fullmatch(re.escape(prefix) + "([1-9][0-9]*)", job.get("check_run_url") or "")
    if not check:
        return False
    annotations = github_api(f"check-runs/{check[1]}/annotations?per_page=100")
    return any(a["message"] == "The job was not acquired by Runner of type hosted even after multiple attempts"
               for a in annotations)


def legacy_waiting_artifact(items, qa, base, pr, waiting):
    """Verify one unexpired pre-attempt integration artifact for migration."""
    found = waiting_item(items, f"qa-waiting-{qa}-{pr}-{waiting}", qa, base, "legacy ")
    if not found:
        return False
    item, payload = found
    if item["expired"]:
        raise StaleRecovery("expired legacy waiting binding")
    expected = dict(mode="waiting", pr=pr, integration=waiting)
    require(canonical(payload) == canonical(expected), "Unbound legacy waiting evidence")
    return True


def valid_waiting(qa, attempt, base, head, number, waiting_id, kind, statuses):
    """Validate the current artifact and the durable one-pass stage sequence."""
    expected = waiting_record(kind, qa, attempt, base, head, number, waiting_id)
    listing = github_api(f"actions/runs/{qa}/artifacts?per_page=100")
    require(len(listing["artifacts"]) == listing["total_count"], "Incomplete waiting artifact inventory")
    artifacts = listing["artifacts"]
    legacy_name = f"qa-waiting-{qa}-{number}-{waiting_id}"
    legacy = kind == "integration" and any(item["name"] == legacy_name for item in artifacts)
    current_name = waiting_marker_name(kind, qa, attempt, number, waiting_id)
    require(not (legacy and any(item["name"] == current_name for item in artifacts)), "Mixed waiting evidence")
    current = waiting_artifact(artifacts, expected)
    if not current:
        if kind != "integration" or not legacy_waiting_artifact(artifacts, qa, base, number, waiting_id):
            return False
        require(attempt == 1, "Legacy waiting evidence cannot start a new attempt")
    return waiting_transition_allowed(statuses, RUNS + str(qa), kind, attempt)


def pending_wait(head, mode, kind, completed):
    """Return the status chain and backing QA for the current pending wait."""
    statuses = commit_status_history(github_api, head)
    status = next((s for s in statuses if s["context"] == CONTEXT[mode]), None)
    match = status and re.fullmatch(rf"Waiting for {kind} ([1-9][0-9]*)", status["description"] or "")
    waiting_id = int(match[1]) if match else None
    if not (status and status["state"] == "pending" and status["creator"]["id"] == 41898282
            and status["creator"]["login"] == "github-actions[bot]"
            and waiting_id is not None and waiting_id <= completed):
        return None
    target = re.fullmatch(re.escape(RUNS) + r"([1-9][0-9]*)", status["target_url"] or "")
    return (statuses, int(target[1]), waiting_id) if target else None


def recovery_target(run, mode, base):
    """Return only a job/run rerun endpoint, never a status or an untrusted URL."""
    import pr_build
    import infra_evidence as evidence
    if not (run["event"] == "pull_request" and run["path"] == CI and run["status"] == "completed"
            and run["repository"]["full_name"] == REPOSITORY and positive(run["id"])
            and positive(run["run_attempt"]) and re.fullmatch(SHA, run["head_sha"])):
        return
    refs = [r for r in run["referenced_workflows"] if r["path"].startswith(evidence.PREFIX)]
    if len(refs) != 1:
        return
    ref = refs[0]
    match = re.fullmatch(r"refs/pull/([1-9][0-9]*)/merge", ref["ref"] or "")
    if not match or not re.fullmatch(SHA, ref["sha"]) or ref["path"] != evidence.PREFIX + ref["sha"]:
        return
    number = int(match[1])
    rid, attempt, head = run["id"], run["run_attempt"], run["head_sha"]
    pr = github_api(f"pulls/{number}")
    if pr["state"] != "open" or pr["head"]["sha"] != head or pr["base"]["ref"] != "main":
        return
    pr_build.verify_pr_identity(run, pr, number)
    # GitHub may report the common ancestor. Verify the real merge parents.
    try:
        pr_build._merge_binding(pr, run, base, ref)
    except ValueError as error:
        if str(error) != "Package workflow revision is unrelated to the current PR base and head":
            raise
        raise StaleRecovery("stale integration merge binding") from error
    rows = evidence.inventory(f"actions/workflows/colocated_runner_test.yml/runs?event=pull_request&head_sha={head}&per_page=100")
    latest_run = max((r for r in rows["workflow_runs"] if evidence.possibly_current(r, number)), key=lambda r: r["id"])
    if (latest_run["id"], latest_run["run_attempt"], latest_run["status"]) != (rid, attempt, "completed"):
        return

    # Do not automatically rerun fork jobs. Only the original
    # hosted acquisition diagnostic permits retry, not a test log or cancellation.
    if (run["head_repository"]["full_name"] == REPOSITORY and attempt in (1, 2)
            and (attempt == 2 or run["conclusion"] in ("failure", "cancelled"))):
        jobs = evidence._pages(f"actions/runs/{rid}/attempts/1/jobs?per_page=100", "jobs")
        mac = [j for j in jobs if j["name"] == "macos-integration"]
        if len(mac) == 1 and unassigned(mac[0]):
            if attempt == 1:
                return f"jobs/{mac[0]['id']}/rerun"
            # A partial job rerun does not refresh the attempt-bound measurement.
            if run["conclusion"] == "success":
                retried = evidence._pages(f"actions/runs/{rid}/attempts/2/jobs?per_page=100", "jobs")
                if not any(j["name"] == "macos-integration" and j["conclusion"] == "success" for j in retried):
                    return
                # GitHub copies even untouched jobs into the new attempt with
                # new IDs. The job result alone says nothing about artifact age.
                measures = [j for j in retried if j["name"] == "infrastructure / measure"]
                artifacts = github_api(f"actions/runs/{rid}/artifacts?per_page=100")
                require(len(artifacts["artifacts"]) == artifacts["total_count"], "Incomplete artifact inventory")
                if (not any(a["name"] == f"qa-infrastructure-{rid}-{attempt}" for a in artifacts["artifacts"])
                        and len(measures) == 1 and positive(measures[0]["id"])
                        and measures[0]["conclusion"] == "success"):
                    return f"jobs/{measures[0]['id']}/rerun"

    pending = pending_wait(head, mode, "integration", rid)
    if pending:
        statuses, qa, waiting_id = pending
        attempt = writer(qa, base)
        # A pending status alone is not authority to rerun arbitrary workflows.
        if attempt and valid_waiting(qa, attempt, base, head, number, waiting_id, "integration", statuses):
            return f"runs/{qa}/rerun"


def workflow_inventory(endpoint, label):
    """Read one bounded workflow inventory without accepting a silent prefix."""
    first = github_api(endpoint)
    total = first["total_count"]
    require(type(total) is int and 0 <= total <= 1000, f"Invalid {label} inventory")
    rows = []
    for offset in range(0, total, 100):
        page = first if not offset else github_api(f"{endpoint}&page={offset // 100 + 1}")
        batch = page["workflow_runs"]
        require(page["total_count"] == total and len(batch) == min(100, total - offset),
                f"Changed {label} inventory")
        rows.extend(batch)
    require(all(isinstance(row, dict) and positive(row.get("id")) for row in rows)
            and len({row["id"] for row in rows}) == len(rows), f"Duplicate {label} inventory")
    return rows


def active_pr_qa(base, collision_candidates):
    """Whether protected QA is active for any same-repository same-head candidate."""
    endpoint = ("actions/workflows/agentic_qa_pr.yml/runs?event=workflow_run"
                f"&head_sha={base}&per_page=100")
    rows = workflow_inventory(endpoint, "fresh QA")
    prefix = "PR Agentic QA for candidate "
    for row in rows:
        if not (row.get("status") != "completed" and row.get("event") == "workflow_run"
                and row.get("path") == PR_QA and row.get("head_branch") == "main"
                and row.get("head_sha") == base
                and row.get("repository", {}).get("full_name") == REPOSITORY
                and row.get("head_repository", {}).get("full_name") == REPOSITORY):
            continue
        display = row.get("display_title")
        match = isinstance(display, str) and re.fullmatch(re.escape(prefix) + r"([1-9][0-9]*)", display)
        if not match:
            # Legacy or requested-action titles cannot be mapped back to a
            # candidate. Keep recovery suppressed rather than inferring safety.
            return True
        if int(match[1]) in collision_candidates:
            return True
    return False


def package_recovery_target(run, mode, base):
    """Validate a bounded package wait against the newest completed package."""
    import pr_build
    if not (run["event"] == "pull_request" and run["path"] == PR_CANDIDATE
            and run["status"] == "completed" and run["conclusion"] == "success"
            and run["repository"]["full_name"] == REPOSITORY
            and positive(run["id"]) and positive(run["run_attempt"]) and positive(run.get("workflow_id"))
            and re.fullmatch(SHA, run["head_sha"])):
        return
    if run.get("display_title") in {"Metadata only", "Unrelated edit"}:
        return
    refs = run.get("pull_requests")
    number = None
    if isinstance(refs, list) and len(refs) == 1 and positive(refs[0].get("number")):
        number = refs[0]["number"]
    elif refs == []:
        try:
            package = pr_build._packaging(run)
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            return
        match = re.fullmatch(r"refs/pull/([1-9][0-9]*)/merge", package.get("ref") or "")
        if match:
            number = int(match[1])
    if number is None:
        return
    rid, head = run["id"], run["head_sha"]
    pr = github_api(f"pulls/{number}")
    if pr["state"] != "open" or pr["head"]["sha"] != head or pr["base"]["ref"] != "main":
        return
    pr_build.verify_pr_identity(run, pr, number)

    endpoint = ("actions/workflows/pr_qa_candidate.yml/runs?event=pull_request"
                f"&head_sha={head}&per_page=100")
    rows = workflow_inventory(endpoint, "same-head package")
    same_head = [row for row in rows if row.get("workflow_id") == run.get("workflow_id")
                 and row.get("head_repository", {}).get("id") == run["head_repository"]["id"]
                 and row.get("head_sha") == head]
    # Evidence linkage and collision prevention intentionally differ. Only the
    # exact package association can make this run the newest evidence for the
    # waiting PR. Completed-action QA runs for every association share the
    # repository-id/head concurrency group, so the collision set stays broader.
    import controller
    evidence_family = [row for row in same_head if row.get("display_title") not in {"Metadata only", "Unrelated edit"}
                       and controller.same_package_association(run, row)]
    collision_candidates = {row["id"] for row in same_head if positive(row.get("id"))}
    if not evidence_family or max(row["id"] for row in evidence_family) != rid:
        return

    pending = pending_wait(head, mode, "package", rid)
    if not pending:
        return
    statuses, qa, waiting_id = pending
    attempt = writer(qa, base)
    if not attempt:
        return
    if valid_waiting(qa, attempt, base, head, number, waiting_id, "package", statuses):
        if not active_pr_qa(base, collision_candidates):
            return f"runs/{qa}/rerun"


def recover():
    env = os.environ
    base, mode = env["GITHUB_SHA"], env["QA_ROLLOUT"]
    require(mode in CONTEXT and env["GITHUB_REPOSITORY"] == REPOSITORY
            and env["GITHUB_REF"] == "refs/heads/main" and env["GITHUB_REF_PROTECTED"] == "true"
            and current_main() == base, "Expected protected main")
    require(env["GITHUB_EVENT_NAME"] == "workflow_run", "Unexpected recovery event")
    event = read_json(Path(env["GITHUB_EVENT_PATH"]), 4 * 1024**2)
    require(event["action"] == "completed", "Expected completed CI")
    source = event["workflow_run"]
    require(positive(source["id"]), "Invalid event ID")
    package_ids = []
    if source["path"] == PR_QA:
        # Both completion orders are possible, including CI finishing just
        # before the pending status is posted. Read metadata only.
        qa = source["id"]
        listing = github_api(f"actions/runs/{qa}/artifacts?per_page=100")
        markers = [marker for item in listing["artifacts"]
                   if (marker := parse_waiting_marker(item["name"])) and marker["run"] == qa]
        ids = list(dict.fromkeys(marker["waiting"] for marker in markers if marker["kind"] == "integration"))
        legacy = [marker for item in listing["artifacts"]
                  if (marker := parse_legacy_waiting_marker(item["name"])) and marker["run"] == qa]
        ids = list(dict.fromkeys(ids + [marker["waiting"] for marker in legacy]))
        package_ids = list(dict.fromkeys(marker["waiting"] for marker in markers if marker["kind"] == "package"))
    elif source["path"] == CI and source["event"] == "pull_request":
        ids = [source["id"]]
    else:
        require(source["path"] == CI and source["event"] == "schedule", "Unexpected recovery event")
        since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=36)
        created = f"created=%3E%3D{since:%Y-%m-%dT%H:%M:%SZ}&per_page=100"
        recent = github_api("actions/workflows/colocated_runner_test.yml/runs?event=pull_request&" + created)
        ids = [r["id"] for r in recent["workflow_runs"] if r["status"] == "completed"]
        packages = github_api("actions/workflows/pr_qa_candidate.yml/runs?event=pull_request&" + created)
        package_ids = [r["id"] for r in packages["workflow_runs"] if r["status"] == "completed"]
    failed = []
    for rid, resolve in [(rid, recovery_target) for rid in ids] + [(rid, package_recovery_target) for rid in package_ids]:
        try:
            require(positive(rid), "Invalid recovery run")
            run = github_api(f"actions/runs/{rid}")
            require(run["id"] == rid, "Unexpected run")
            target = resolve(run, mode, base)
            if target and current_main() == base:
                # Recheck after pagination and annotation reads. Concurrent events
                # must not consume another attempt on a changed workflow.
                if resolve(github_api(f"actions/runs/{rid}"), mode, base) != target:
                    continue
                print(f"CI {rid}, attempt {run['run_attempt']}: {target}")
                gh("-X", "POST", f"repos/{REPOSITORY}/actions/{target}")
        except StaleRecovery as error:
            print(f"Skipped CI {rid}: {error}; update the PR onto current protected main "
                  "and wait for fresh package and integration evidence")
        except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            print(f"Skipped CI {rid}: {type(error).__name__}")
            failed.append(rid)
    require(not failed, "Recovery incomplete, see skipped runs")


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
    recover() if sys.argv[1:] == ["recover"] else main()
