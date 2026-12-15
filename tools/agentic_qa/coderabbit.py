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
API = f"https://api.github.com/repos/{REPOSITORY}"


def pages(endpoint, checks=False):
    """Read every page or reject the entire snapshot, including GitHub's checks cap."""
    rows, seen, total = [], set(), None
    for page in range(1, 101):
        query = "filter=all&" if checks else ""
        batch = github_api(f"{endpoint}?{query}per_page=100&page={page}")
        if checks:
            count = batch["total_count"]
            require(type(count) is int and 0 <= count < 1000 and total in (None, count),
                    "Changed or capped check listing")
            total, batch = count, batch["check_runs"]
        require(isinstance(batch, list) and len(batch) <= 100, "Malformed review page")
        for row in batch:
            require(positive(row["id"]) and row["id"] not in seen, "Duplicate or invalid review record")
            seen.add(row["id"])
            rows.append(row)
        if len(batch) < 100:
            require(total in (None, len(rows)), "Incomplete check listing")
            return rows
    raise ValueError("Incomplete review listing")


def bot(actor):
    return (isinstance(actor, dict) and actor.get("type") == "Bot"
            and (actor.get("id"), actor.get("login")) == BOT)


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
    require(current(pr, head) == before, "PR changed during collection")
    return dict(snapshot, pr=pr, head=head, files=before[0], base=before[1])


def assess(snapshot, pr, head, check_id, review_id, case_digest):
    """Keep check and review IDs separate. A common SHA does not prove a common attempt."""
    require((pr, head) == (snapshot["pr"], snapshot["head"]) and positive(check_id)
            and positive(review_id) and re.fullmatch("[0-9a-f]{64}", case_digest),
            "Invalid requested audit binding")
    pull = f"{API}/pulls/{pr}"
    checks = []
    for run in snapshot["checks"]:
        app = run.get("app") or {}
        if ((app.get("id"), app.get("slug")) == APP and run["head_sha"] == head
                and any(p["number"] == pr and p["url"] == pull and p["head"]["sha"] == head
                        for p in run["pull_requests"])):
            checks.append({k: run[k] for k in ("id", "name", "status", "conclusion")})
    statuses = [s["id"] for s in snapshot["statuses"] if bot(s.get("creator"))
                and s["url"] == f"{API}/statuses/{head}"]
    reviews = [r for r in snapshot["reviews"] if bot(r.get("user")) and r["commit_id"] == head
               and r["pull_request_url"] == pull and r.get("submitted_at")]
    review = next((r for r in reviews if r["id"] == review_id), None)
    findings = [c["id"] for c in snapshot["inline"] if review and bot(c.get("user"))
                and c["pull_request_review_id"] == review_id and c["pull_request_url"] == pull
                and c["original_commit_id"] == head and not c.get("in_reply_to_id")]
    # Issue comments are mutable and lack a trusted commit/attempt association.
    walkthroughs = [dict(id=c["id"], updated_at=c["updated_at"], digest=digest(c["body"]))
                    for c in snapshot["comments"] if bot(c.get("user"))
                    and c["issue_url"] == f"{API}/issues/{pr}" and "<!-- walkthrough_start -->" in c["body"]]
    selected = next((c for c in checks if c["id"] == check_id), None)
    reasons = ["unverified-attempt-link", "unverified-case-digest", "unverified-full-coverage",
               "unverified-audit-contract"]
    # Text can disclose a gap but cannot certify coverage or clean findings.
    coverage = re.findall(r"Files selected for processing: ([0-9]{1,6})</summary>",
                          (review or {}).get("body") or "")
    files = int(coverage[0]) if len(coverage) == 1 else None
    if files is not None and files < snapshot["files"]:
        reasons.append("partial-review")
    if checks and checks[0]["id"] != check_id:
        reasons.append("different-latest-check")
    if reviews and reviews[-1]["id"] != review_id:
        reasons.append("different-latest-review")
    if not selected or selected["name"] != AUDIT:
        reasons.append("missing-dedicated-check")
    if not selected or (selected["status"], selected["conclusion"]) != ("completed", "success"):
        reasons.append("check-incomplete-or-unsuccessful")
    if not review:
        reasons.append("missing-current-review")
    if findings or (review and review["state"] == "CHANGES_REQUESTED"):
        reasons.append("findings-present")
    # A digest of the requested binding is only a local receipt. No signed
    # provider field attests to it, even if a comment repeats the value.
    binding = digest([APP, pr, head, snapshot["base"], check_id, review_id, case_digest])
    return dict(binding=binding, result="incomplete", reasons=reasons, pr=pr, head=head, base=snapshot["base"],
                expected_cases=case_digest, reported_files=files, changed_files=snapshot["files"], check_id=check_id,
                review_id=review_id, checks=checks, statuses=statuses, reviews=[r["id"] for r in reviews],
                inline=findings, walkthroughs=walkthroughs,
                counts={k: len(v) for k, v in snapshot.items() if isinstance(v, list)})


if __name__ == "__main__":
    from controller import inventory

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr", type=int)
    parser.add_argument("head")
    parser.add_argument("check", type=int)
    parser.add_argument("review", type=int)
    args = parser.parse_args()
    data = collect(args.pr, args.head)
    items = [i for i in inventory(args.head) if "pr" in i["modes"]]
    require(current(args.pr, args.head) == (data["files"], data["base"]), "Stale inventory")
    print(json.dumps(assess(data, args.pr, args.head, args.check, args.review, digest(items)), indent=2))
    raise SystemExit(2)
