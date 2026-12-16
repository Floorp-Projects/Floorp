# SPDX-License-Identifier: MPL-2.0
"""Read-only PR audit diagnostics. No CodeRabbit result currently grants approval."""
import argparse
import json
import re

from cases import require
from contract import digest, positive
from pr_build import github_api, REPOSITORY

APP = (347564, "coderabbitai")
BOT = (136622811, "coderabbitai[bot]")
AUDIT = "Floorp Agentic QA Audit"
# Runs 153186121828 and 153210594110 had the same name and policy blob,
# but different external IDs. Keep each opaque ID in its own receipt.
TRIAL_NAME = "CodeRabbit / b7dacfbb0421"
TRIAL_EXTERNAL = re.compile(r"coderabbit-configuration-v1:[0-9a-f]{64}")
API = f"https://api.github.com/repos/{REPOSITORY}"


def pages(endpoint, checks=False, *, annotations=None):
    """Read every page or reject the entire snapshot, including GitHub's checks cap."""
    rows, seen, total = [], set(), annotations
    if annotations is not None:
        require(type(annotations) is int and 0 <= annotations < 10000, "Invalid annotation count")
        if not annotations:
            return []
    for page in range(1, 101):
        query = "filter=all&" if checks else ""
        batch = github_api(f"{endpoint}?{query}per_page=100&page={page}")
        if checks:
            require(isinstance(batch, dict), "Malformed check page")
            count = batch.get("total_count")
            require(type(count) is int and 0 <= count < 1000 and total in (None, count),
                    "Changed or capped check listing")
            total, batch = count, batch.get("check_runs")
        require(isinstance(batch, list) and len(batch) <= 100, "Malformed review page")
        for row in batch:
            require(isinstance(row, dict), "Malformed review record")
            if annotations is None:
                key = row.get("id")
                require(positive(key), "Invalid review record")
            else:
                # Annotations have no ID. Repeated content could be a replayed page.
                require(positive(row.get("start_line")) and positive(row.get("end_line"))
                        and row["start_line"] <= row["end_line"]
                        and row.get("annotation_level") in ("notice", "warning", "failure")
                        and all(isinstance(row.get(k), str) and row[k] for k in ("path", "message")),
                        "Malformed annotation")
                key = digest(row)
            require(key not in seen, "Duplicate review record")
            seen.add(key)
            rows.append(row)
        if len(batch) < 100:
            require(total in (None, len(rows)), "Incomplete check or annotation listing")
            return rows
    raise ValueError("Incomplete review listing")


def bot(actor):
    return (isinstance(actor, dict) and actor.get("type") == "Bot"
            and (actor.get("id"), actor.get("login")) == BOT)


def publisher(run):
    app = run.get("app") or {}
    return (app.get("id"), app.get("slug")) == APP


def without_query(value):
    # Review links can carry a scope parameter, including inside Markdown.
    if isinstance(value, str):
        return re.sub(r"(https?://[^\s?#)]+)[?#][^\s)]*", r"\1", value, flags=re.I)
    return value


def describe(run, annotations):
    fields = ("id", "name", "status", "conclusion", "head_sha", "external_id",
              "html_url", "details_url", "started_at", "completed_at")
    record = {k: without_query(run.get(k)) for k in fields}
    output = run.get("output") or {}
    return dict(record, app={k: run["app"][k] for k in ("id", "slug")},
                check_suite=run.get("check_suite"), pull_requests=run["pull_requests"],
                output={k: without_query(output.get(k)) for k in
                        ("title", "summary", "text", "annotations_count")},
                annotations=[{k: without_query(v) for k, v in a.items()} for a in annotations])


def current(pr, head):
    data = github_api(f"pulls/{pr}")
    require(data["number"] == pr and data["state"] == "open" and data["head"]["sha"] == head
            and data["base"]["repo"]["full_name"] == REPOSITORY, "PR changed or closed")
    return data["changed_files"], data["base"]["sha"]


def collect(pr, head):
    require(positive(pr) and re.fullmatch("[0-9a-f]{40}", head), "Invalid review target")
    before = current(pr, head)
    snapshot = dict(
        checks=pages(f"commits/{head}/check-runs", checks=True),
        statuses=pages(f"commits/{head}/statuses"),
        reviews=pages(f"pulls/{pr}/reviews"),
        inline=pages(f"pulls/{pr}/comments"),
        comments=pages(f"issues/{pr}/comments"),
    )
    annotations = {}
    for run in snapshot["checks"]:
        if publisher(run):
            count = (run.get("output") or {}).get("annotations_count")
            require(count is not None, "Missing annotation count")
            annotations[run["id"]] = pages(f"check-runs/{run['id']}/annotations", annotations=count)
    require(current(pr, head) == before, "PR changed during collection")
    return dict(snapshot, pr=pr, head=head, files=before[0], base=before[1], annotations=annotations)


def recheck(snapshot):
    """Detect changed attempts during inventory. This is not an atomic provider snapshot."""
    pr, head = snapshot["pr"], snapshot["head"]
    latest = pages(f"commits/{head}/check-runs", checks=True)
    require([r for r in latest if publisher(r)] == [r for r in snapshot["checks"] if publisher(r)],
            "CodeRabbit checks changed during collection")
    require(current(pr, head) == (snapshot["files"], snapshot["base"]), "Stale inventory")


def reported_files(body):
    matches = re.findall(r"Files selected for processing: ([0-9]{1,6})(?:</strong>)?</summary>", body)
    return int(matches[0]) if len(matches) == 1 else None


def trial_check(run, pr, head):
    """Classify an observed trial only. Never use this as an approval predicate."""
    if not (positive(pr) and run["name"] == TRIAL_NAME and run["output"]["title"] == AUDIT
            and isinstance(run["external_id"], str) and TRIAL_EXTERNAL.fullmatch(run["external_id"])
            and isinstance(run["check_suite"], dict) and positive(run["check_suite"].get("id"))):
        return False
    for link in run["pull_requests"]:
        if (link.get("number") == pr and link.get("url") == f"{API}/pulls/{pr}"
                and link["head"].get("sha") == head
                and all((link.get(side, {}).get("repo") or {}).get("url") == API
                        for side in ("head", "base"))):
            return True
    return False


def assess(snapshot, pr, head, check_id, review_id, case_digest):
    """Keep check and review IDs separate. A common SHA does not prove a common attempt."""
    require((pr, head) == (snapshot["pr"], snapshot["head"])
            and (positive(check_id) or (check_id is None and review_id is None))
            and (review_id is None or positive(review_id)) and re.fullmatch("[0-9a-f]{64}", case_digest),
            "Invalid requested audit binding")
    pull = f"{API}/pulls/{pr}"
    checks = []
    for run in snapshot["checks"]:
        if (publisher(run) and run["head_sha"] == head
                and any(p["number"] == pr and p["url"] == pull and p["head"]["sha"] == head
                        for p in run["pull_requests"])):
            checks.append(describe(run, snapshot.get("annotations", {}).get(run["id"], [])))
    statuses = [s["id"] for s in snapshot["statuses"] if bot(s.get("creator"))
                and s["url"] == f"{API}/statuses/{head}"]
    reviews = [r for r in snapshot["reviews"] if bot(r.get("user")) and r["commit_id"] == head
               and r["pull_request_url"] == pull and r.get("submitted_at")]
    review = next((r for r in reviews if r["id"] == review_id), None)
    findings = [c["id"] for c in snapshot["inline"] if review and bot(c.get("user"))
                and c["pull_request_review_id"] == review_id and c["pull_request_url"] == pull
                and c["original_commit_id"] == head and not c.get("in_reply_to_id")]
    # Issue comments are mutable and lack a trusted commit/attempt association.
    walkthroughs = [dict(id=c["id"], updated_at=c["updated_at"], digest=digest(c["body"]),
                         reported_files=reported_files(c["body"]) if f"Last reviewed commit: {head}" in c["body"]
                         else None)
                    for c in snapshot["comments"] if bot(c.get("user"))
                    and c["issue_url"] == f"{API}/issues/{pr}" and "<!-- walkthrough_start -->" in c["body"]]
    selected = next((c for c in checks if c["id"] == check_id), None)
    reasons = ["unverified-attempt-link", "unverified-case-digest", "unverified-full-coverage",
               "unverified-audit-contract", "unverified-policy-revision", "unverified-findings-resolution"]
    dedicated = [c["id"] for c in checks if trial_check(c, pr, head)]
    if not dedicated:
        reasons.append("missing-dedicated-check")
    if check_id not in dedicated:
        reasons.append("unverified-check-identity")
    # Text can disclose a gap but cannot certify coverage or clean findings.
    files = reported_files((review or {}).get("body") or "")
    counts = [files] + [w["reported_files"] for w in walkthroughs]
    if any(n is not None and n < snapshot["files"] for n in counts):
        reasons.append("partial-review")
    # Listing order is a diagnostic hint only. A generic run must not supersede
    # a separate check, and a matching display title cannot establish identity.
    attempts = [c for c in checks if selected and c["name"] == selected["name"]]
    if len(attempts) > 1:
        reasons.append("multiple-check-attempts")
    if attempts and attempts[0]["id"] != check_id:
        reasons.append("different-latest-check")
    if reviews and reviews[-1]["id"] != review_id:
        reasons.append("different-latest-review")
    if not selected or (selected["status"], selected["conclusion"]) != ("completed", "success"):
        reasons.append("check-incomplete-or-unsuccessful")
    if not review:
        reasons.append("missing-current-review")
    if findings or (review and review["state"] == "CHANGES_REQUESTED") or (selected and selected["annotations"]):
        reasons.append("findings-present")
    # A digest of the requested binding is only a local receipt. No signed
    # provider field attests to it, even if a comment repeats the value.
    binding = digest([APP, pr, head, snapshot["base"], check_id, review_id, case_digest])
    return dict(binding=binding, result="incomplete", reasons=reasons, pr=pr, head=head, base=snapshot["base"],
                expected_cases=case_digest, reported_files=files, changed_files=snapshot["files"], check_id=check_id,
                review_id=review_id, checks=checks, trial_checks=dedicated,
                statuses=statuses, reviews=[r["id"] for r in reviews],
                inline=findings, walkthroughs=walkthroughs,
                counts={k: len(v) for k, v in snapshot.items() if isinstance(v, list)})


if __name__ == "__main__":
    from controller import inventory

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr", type=int)
    parser.add_argument("head")
    parser.add_argument("check", type=int, nargs="?", help="Omit for a listing with no selected attempt")
    parser.add_argument("review", type=int, nargs="?", help="Omit if no corresponding review exists")
    args = parser.parse_args()
    data = collect(args.pr, args.head)
    items = [i for i in inventory(args.head) if "pr" in i["modes"]]
    recheck(data)
    print(json.dumps(assess(data, args.pr, args.head, args.check, args.review, digest(items)), indent=2))
    raise SystemExit(2)
