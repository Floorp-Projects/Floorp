# SPDX-License-Identifier: MPL-2.0
"""Protected-main intake, independent ACP roles, and final GitHub revalidation."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import cases
from cases import require
from contract import (RUNNERS, MissingConfirmation, binding, canonical, check_plan, digest, write_plan,
                      inspect_results, manual_confirmations, manual_obligation, positive, read_json)
import devin
import daylight_scope
from contract import DAYLIGHT
import mira_audit
from evidence_summary import write_summary
import pr_build
from pr_build import github_api
import scope
import stable
import stable_diff
import stable_turns
from transport import fetch_results, receipts, result_artifacts

WORK = Path("_dist/agentic-qa")
ARTIFACT = WORK / "report"
SKILLS = Path(__file__).resolve().parents[2] / ".agents/skills"
# Up to 48 cases on five targets can carry small inline manual screenshots.
REPORT_LIMIT = 24 * 1024**2


def emit(**values):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in values.items():
            require("\n" not in str(value) and "\r" not in str(value), "Invalid CI output")
            print(f"{key}={value}", file=output)


def role(name, contract, data):
    guidance = (SKILLS / f"floorp-qa-{name}/SKILL.md").read_text(encoding="utf-8")
    return devin.ask(guidance + "\n" + contract, data)


def inventory(sha):
    tree = github_api(f"git/trees/{sha}?recursive=1")
    require(tree["truncated"] is False, "Truncated case inventory")
    paths, files = set(), {}
    for node in tree["tree"]:
        name = node["path"]
        regular = node["mode"] in {"100644", "100755"} and node["type"] == "blob"
        if regular:
            paths.add(name)
        if node["type"] == "tree" or "_qa" not in name.split("/"):
            continue
        require(regular and node["size"] <= 65536 and len(files) < 128, "Invalid matrix source")
        blob = github_api("git/blobs/" + node["sha"])
        data = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
        require(blob["sha"] == node["sha"] and len(data) == node["size"], "Changed matrix")
        files[name] = data.decode()
    return cases.discover(files, paths)


def pr_changes(number, pr):
    total = pr["changed_files"]
    require(positive(total) and total <= 3000, "Incomplete PR change set")
    changes = []
    for page in range(1, (total + 99) // 100 + 1):
        changes.extend(github_api(f"pulls/{number}/files?per_page=100&page={page}"))
    require(len(changes) == len({f["filename"] for f in changes}) == total, "Changed PR listing")
    return changes


def brief(changes, items):
    # Keep every path, and disclose shortened or absent patches to the reviewer.
    budget = min(3000, 80000 // max(1, len(changes)))
    diff = []
    for change in changes:
        patch = change.get("patch", "")
        previous = change.get("previous_filename")
        if change["status"] == "renamed":
            require(isinstance(previous, str) and previous.strip(), "Missing rename origin")
        entry = dict(path=change["filename"], status=change["status"], patch=patch[:budget],
                     incomplete=not patch or len(patch) > budget)
        if previous:
            entry["previous_filename"] = previous
        diff.append(entry)
    return {"diff": diff, "cases": items, "operations": cases.OPERATIONS}


def require_current_main(expected):
    # The PR and the workflow run can both report an older base after main advances.
    require(pr_build.current_main() == expected,
            "Cannot confirm the current main branch for this PR candidate")


def pr_cases(items, number, base, head, changes, review):
    """Apply a signed scope decision only to the known Daylight manual cases."""
    applicable = [item for item in items if "pr" in item["modes"]]
    daylight = [item for item in applicable if item["key"] in DAYLIGHT]
    if (len(daylight) != len(DAYLIGHT)
            or not all(item["source"] == ".github/daylight/_qa/cases.yaml"
                       and item["required"] is True and item["automation"] == "manual"
                       for item in daylight)
            or not daylight_scope.isolated_from_daylight(changes)):
        return applicable, []
    receipt = github_api(f"pulls/{number}/reviews/{review}")
    require(receipt["id"] == review
            and mira_audit.receipt_verdict(receipt, number, base, head, changes) == "Passed",
            "Invalid scope receipt")
    prefix = mira_audit.header(number, base, head, changes, "Passed") + "DAYLIGHT_SCOPE=UNAFFECTED\n<pre>"
    if not receipt["body"].replace("\r\n", "\n").startswith(prefix):
        return applicable, []
    return [item for item in applicable if item["key"] not in DAYLIGHT], sorted(DAYLIGHT)


def prepare(run, attempt, sha, source_run, bundle):
    require(bool(source_run) != bool(bundle), "Select exactly one source")
    merge = ""
    if source_run:
        require(positive(source_run), "Invalid PR build run")
        source = github_api(f"actions/runs/{source_run}")
        number = pr_build.associated_pr(source)
        require_current_main(sha)
        candidates, pr, merge = pr_build.resolve_for_base(number, source_run, sha)
        head = pr["head"]["sha"]
        require(re.fullmatch("[0-9a-f]{40}", head) and head == source["head_sha"]
                and pr["state"] == "open", "PR moved")
        items = inventory(head)
        changes = pr_changes(number, pr)
        needed, reason = scope.assess(changes, items, cases.local())
        require(all(c["head"] == head for c in candidates.values()), "Head changed while planning")
        # A prose-only exemption will not go through the later evidence recheck.
        require_current_main(sha)
        if not needed:
            return dict(mode="exempt", reason=reason, head=head, pr=number, base=sha, merge_binding=merge)
        review = mira_audit.verify(number, sha, head, changes, github_api)
        base, mode = sha, "pr"
        items, omitted = pr_cases(items, number, base, head, changes, review)
    else:
        candidates = stable.resolve(bundle, sha, run, attempt)
        head, base = sha, candidates["linux-x64"]["previous"]["head"]
        comparison = github_api(f"compare/{base}...{head}?per_page=1")
        changes = comparison["files"]
        require(comparison["status"] == "ahead" and comparison["base_commit"]["sha"] == base
                and 0 < len(changes) <= stable_diff.API_LIMIT, "Incomplete Stable diff or wrong lineage")
        number, review, items, mode = None, None, cases.local(), "stable"
    context = brief(changes, [item for item in items if mode in item["modes"]])
    if mode == "pr" and omitted:
        context["daylight_excluded"] = omitted
    if mode == "stable":
        context.update(base=base, head=head)
        if len(changes) == stable_diff.API_LIMIT:
            # GitHub paginates commits, not files. Replace the capped page
            # with a complete comparison of the two trusted release trees.
            context.update(stable_diff.complete(base, head, changes))
        elif any(row["incomplete"] for row in context["diff"]):
            stable_diff.complete_patches(base, head, context["diff"])
        # Read only tracked files of the trusted release revision.
        specs = {item["spec"] for item in items}
        context["specs"] = {path: Path(path).read_text(encoding="utf-8")[:6000] for path in specs}
    return dict(mode=mode, run=run, attempt=attempt, base=base, head=head, pr=number,
                merge_binding=merge,
                pr_author=pr["user"]["id"] if mode == "pr" else None,
                source_run=source_run, bundle=bundle, review_id=review, candidates=candidates,
                context=context)


def run_cases(items, candidates):
    """Keep manual instructions, patches and specifications out of execution turns."""
    return [
        {"key": item["key"], "targets": [t for t in item["targets"] if t in candidates],
         "operations": item["steps"] if item["automation"] == "auto" else []}
        for item in items
    ]


def instructions(plan):
    context = plan.pop("context")
    items = context["cases"]
    audit = {"head": plan["head"], "candidates": digest(plan["candidates"])}
    if plan["mode"] == "stable":
        if len(context["diff"]) >= stable_diff.API_LIMIT or "comparison" in context:
            stable_diff.validate(context, plan["base"], plan["head"])
        else:
            require(all(row["patch"] and not row["incomplete"] for row in context["diff"]),
                    "Incomplete Stable patch")
        full = "comparison" not in context and stable_turns.needed(context)
        review_role = role
        if full:
            def review_role(name, contract, data):
                guidance = (SKILLS / f"floorp-qa-{name}/SKILL.md").read_text(encoding="utf-8")
                return stable_turns.review(name, guidance, contract, data, audit)
        author, proposal = review_role("create", cases.GENERATION_RULES +
            ' Return {"impact":"analysis", "additions":[...]}. Include migration risks.', context)
        require(isinstance(proposal["impact"], str) and 0 < len(proposal["impact"]) <= 4000,
                "No change analysis")
        paths = set(subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0"))
        items.extend(cases.validate_generated(proposal["additions"], paths))
        context["impact"] = proposal["impact"]
        extra = ""
        if "comparison" in context:
            extra = (' For this large change, check the complete path list and the excerpt limits. '
                     'If sufficient, also return "reviewed_diff" equal to comparison.digest. '
                     'Otherwise reject with the missing context in findings.')
        reviewer, result = review_role("audit",
            'Return {"approved":boolean,"findings":[blocking finding strings]}. '
            'Require differential coverage. Reject insufficient change or spec context.' + extra, context)
        require(author != reviewer and result["approved"] is True and result["findings"] == [],
                "Independent Stable audit did not approve the cases")
        if "comparison" in context:
            require(result.get("reviewed_diff") == context["comparison"]["digest"],
                    "Independent audit did not cover the full Stable comparison")
            audit["comparison"] = context["comparison"]
            audit["reviewed_diff"] = result["reviewed_diff"]
        audit.update(author=author, reviewer=reviewer, impact=proposal["impact"])
    else:
        require(positive(plan["review_id"]), "Missing dedicated PR audit")
        audit.update(review_id=plan["review_id"])
        if context.get("daylight_excluded"):
            audit["daylight_excluded"] = context["daylight_excluded"]
    audit.update(approved=True, findings=[], digest=digest(items))

    # Let ACP schedule the sealed batches and select one bounded exploration.
    # It cannot delete cases, relax an oracle or send executable text.
    changed = {entry["path"] for entry in context["diff"]}
    impacted = []
    for item in items:
        folder = Path(item["source"]).parent.parent if "source" in item else None
        if (folder is None or item["spec"] in changed or item["source"] in changed or
                folder != Path(".") and any(path.startswith(folder.as_posix() + "/") for path in changed)):
            impacted.append(item["key"])
    executor, selection = role("run", """
Return {"order":[all case keys in priority order],"explore":[]}. Include each case once.
Prioritize impacted case keys. For an optional interaction use 2-4 distinct
action names in explore, starting with startup. Use only operations present in the
impacted automated cases from startup, navigate, sidebar, tabs, windows.
If no impacted case supports an interaction, leave it empty.
""", {"cases": run_cases(items, plan["candidates"]), "impacted": impacted})
    order = selection["order"]
    require(isinstance(order, list) and sorted(order) == sorted(c["key"] for c in items),
            "Agent omitted or repeated a case")
    explore = selection["explore"]
    require(isinstance(explore, list), "Invalid exploration")
    plan.update(schema=1, cases=items, audit=audit, executor=executor, order=order,
                cli=devin.VERSION, model=devin.MODEL)
    if explore:
        allowed = {"startup", "navigate", "tabs", "windows", "sidebar"}
        require(2 <= len(explore) <= 4 and len(set(explore)) == len(explore)
                and explore[0] == "startup" and set(explore) <= allowed, "Invalid exploratory actions")
        targets = [t for t in plan["candidates"] if set(explore) <= {
            s for c in items if c["key"] in impacted and c["automation"] == "auto"
            and t in c["targets"] for s in c["steps"]
        }]
        require(targets, "Exploration exceeded audited scope")
        plan["exploration"] = dict(key="explore.interaction", required=False, automation="auto",
                                   fixture="fresh", steps=explore, targets=targets,
                                   expect={k: True for s in explore for k in cases.OPERATIONS[s]})
    check_plan(plan, digest(plan), plan["run"], plan["attempt"])
    return plan


def recheck(plan):
    if plan["mode"] == "pr":
        current, pr, merge = pr_build.resolve_for_base(plan["pr"], plan["source_run"], plan["base"])
        changes = pr_changes(plan["pr"], pr)
        require(current == plan["candidates"] and
                mira_audit.verify(plan["pr"], plan["base"], plan["head"],
                                  changes, github_api) == plan["audit"]["review_id"],
                "The PR candidate or review changed")
        require(pr["state"] == "open" and pr["head"]["sha"] == plan["head"]
                and pr["user"]["id"] == plan["pr_author"]
                and merge == plan["merge_binding"], "PR head or base changed")
        expected, omitted = pr_cases(inventory(plan["head"]), plan["pr"], plan["base"],
                                     plan["head"], changes, plan["audit"]["review_id"])
        require(omitted == plan["audit"].get("daylight_excluded", [])
                and digest(expected) == digest(plan["cases"]), "PR scope or cases changed")
        require_current_main(plan["base"])
    else:
        stable.verify_artifacts(plan["bundle"], plan["head"], plan["run"], plan["attempt"], plan["candidates"])
        require(stable.previous() == {k: c["previous"] for k, c in plan["candidates"].items()},
                "Previous Stable changed")


# Repository configuration can disable personal approval, never delegate it.
QA_OWNER = 73892113  # Ryosuke-Asano


def maintainers():
    return {QA_OWNER} if str(QA_OWNER) in os.environ.get("QA_MAINTAINERS", "").split(",") else set()


def confirmations(plan):
    comments, seen = [], set()
    for page in range(1, 6):
        batch = github_api(f"commits/{plan['head']}/comments?per_page=100&page={page}")
        require(isinstance(batch, list) and len(batch) <= 100, "Incomplete manual confirmation listing")
        for comment in batch:
            require(positive(comment.get("id")) and comment["id"] not in seen,
                    "Incomplete manual confirmation listing")
            seen.add(comment["id"])
        comments.extend(batch)
        if len(batch) < 100:
            return comments
    raise ValueError("Incomplete manual confirmation listing")


def check_results(plan):
    roots, collected = fetch_results(plan, WORK / "results")
    summary, pending = inspect_results(plan, roots)
    ids = maintainers()
    # Only a pending human observation can wait. Product verification is
    # complete, including later targets and malformed or missing evidence.
    deadline = time.monotonic() + 600
    for tick in range(21):
        if tick:
            time.sleep(min(30, max(0, deadline - time.monotonic())))
        if time.monotonic() >= deadline:
            raise MissingConfirmation("Manual confirmation deadline expired")
        comments = confirmations(plan) if pending and ids else []
        if time.monotonic() >= deadline:
            raise MissingConfirmation("Manual confirmation retrieval exceeded deadline")
        try:
            manual = manual_confirmations(plan, pending, comments, ids)
            if time.monotonic() >= deadline:
                raise MissingConfirmation("Manual validation exceeded deadline")
            approval = stable_image_review(plan, manual, comments)
            if approval:
                summary["image_review"] = approval
            return dict(receipts=collected, manual=manual, **summary)
        except MissingConfirmation:
            if not ids or tick == 20 or time.monotonic() >= deadline:
                raise


def stable_image_review(plan, manual, comments):
    if plan["mode"] != "stable" or not manual:
        return None
    fingerprint = digest({"plan": digest(plan), "manual": manual})
    ids = maintainers()
    require(all(entry["user"] in ids for entry in manual), "Personal manual confirmation required")
    approvals = []
    for comment in comments:
        user = comment.get("user") or {}
        if (comment.get("body") == "floorp-qa-reviewed-v1 " + fingerprint
                and comment.get("commit_id") == plan["head"] and user.get("type") == "User"
                and positive(user.get("id")) and user["id"] in ids
                and positive(comment.get("id")) and comment["created_at"] == comment["updated_at"]):
            approvals.append(dict(user=user["id"], comment=comment["id"], fingerprint=fingerprint))
    if not approvals:
        print("Awaiting personal Stable manual image review", fingerprint, flush=True)
        raise MissingConfirmation("Personal Stable image review missing")
    require(len(approvals) == 1, "Ambiguous Stable image review")
    return approvals[0]


def recheck_evidence(plan, summary):
    # The ACP turn and the personal environment review may both take time.
    # Require the original immutable archives and the same live confirmations.
    require(receipts(result_artifacts(plan)) == summary["receipts"], "Evidence artifacts changed")
    items = {item["key"]: item for item in plan["cases"] if item["required"]}
    missing = {digest(binding(plan, row["target"], items[row["key"]])): manual_obligation(items[row["key"]])
               for row in summary["results"] if row["key"] in items and row["status"] != "pass"}
    comments = confirmations(plan) if missing else []
    current = manual_confirmations(plan, missing, comments, maintainers())
    require(current == summary["manual"], "Manual evidence changed")
    require(stable_image_review(plan, current, comments) == summary.get("image_review"),
            "Stable image review changed")
    recheck(plan)


def observe(plan, summary):
    # Only verified booleans and bounded counters cross into ACP. Never forward
    # uploaded files, credentials, screenshots, manual text or browser messages.
    rows = [
        {**{k: row[k] for k in ("target", "key", "status")},
         "observed": row["observed"] if row["status"] == "pass" else {}}
        for row in summary["results"]
    ]
    items = plan["cases"] + ([plan["exploration"]] if "exploration" in plan else [])
    session, result = role("run", """
Review cross-platform observations for interactions or anomalies that warrant
human investigation. Manual evidence is checked separately by CI. Respond
with {"findings":[short blocking findings]} or an empty findings list.
Never return a gate verdict or request tools.
""", {"observations": rows, "cases": run_cases(items, plan["candidates"])})
    findings = result["findings"]
    require(isinstance(findings, list) and len(findings) <= 32 and all(
        isinstance(f, str) and 0 < len(f) <= 1024 for f in findings
    ), "Invalid observation review")
    return {"session": session, "findings": findings}


def finalize(plan, summary, observation):
    require(observation["session"] and observation["findings"] == [],
            "Unresolved product observation requires investigation")
    require(observation["session"] not in (plan["executor"], plan["audit"].get("author"),
                                            plan["audit"].get("reviewer")), "Independent observer required")
    recheck_evidence(plan, summary)
    verdict = dict(plan=digest(plan), observer=observation["session"], verdict="pass", **summary)
    (ARTIFACT / "verdict.json").write_bytes(canonical(verdict))
    fingerprint = digest(verdict)
    if plan["mode"] == "pr":
        print("Personal PR evidence review fingerprint", fingerprint)
        if "GITHUB_STEP_SUMMARY" in os.environ:
            with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
                print(f"Personal PR evidence review fingerprint `{fingerprint}`", file=out)
    emit(verdict="pass", fingerprint=fingerprint)


def confirm_pr(plan, verdict, fingerprint, approvals, actor_id):
    # A PR binary and its local recorder share a runner account. Enforcing
    # the check therefore needs personal review outside that machine.
    require(plan["mode"] == "pr" and verdict["plan"] == digest(plan) and verdict["verdict"] == "pass"
            and digest(verdict) == fingerprint and positive(actor_id), "Invalid PR proof")
    relevant = [review for review in approvals if any(
        e["name"] == "agentic-qa-pr-evidence" for e in review["environments"]
    ) and review["comment"] == fingerprint]
    require(len(relevant) == 1 and relevant[0]["state"] == "approved",
            "Missing personal review for this attempt and evidence set")
    reviewer = relevant[0]["user"]
    ids = maintainers()
    require(all(entry["user"] in ids for entry in verdict["manual"]), "Personal manual confirmation required")
    require(reviewer["type"] == "User" and positive(reviewer["id"])
            and reviewer["id"] in ids, "Personal QA approval required")
    recheck_evidence(plan, verdict)


def main():
    run, attempt = int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"])
    ARTIFACT.mkdir(parents=True, exist_ok=True)
    command = sys.argv[1]
    if command == "prepare":
        data = prepare(run, attempt, os.environ["GITHUB_SHA"], int(os.environ["SOURCE_RUN"] or 0),
                       json.loads(os.environ["BUNDLE"] or "null"))
        if data["mode"] == "exempt":
            print(data["reason"])
            (ARTIFACT / "exempt.json").write_bytes(canonical(data))
        else:
            (WORK / "input.json").write_bytes(canonical(data))
        emit(mode=data["mode"], pr=data["pr"] or "", merge_binding=data.get("merge_binding", ""))
    elif command == "plan":
        plan = instructions(read_json(WORK / "input.json", 2 * 1024**2))
        write_plan(ARTIFACT / "plan.json", plan)
        matrix = [{"target": t, "runner": RUNNERS[t]} for t in sorted(plan["candidates"])]
        emit(plan_sha=digest(plan), matrix=canonical(matrix).decode())
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            print("## Frozen case bindings", file=summary)
            for target in plan["candidates"]:
                for item in plan["cases"]:
                    if target in item["targets"] and item["required"]:
                        print(f"- {target} {item['key']} `{digest(binding(plan, target, item))}`", file=summary)
    elif command in {"collect", "observe", "final", "confirm"}:
        plan = read_json(ARTIFACT / "plan.json")
        check_plan(plan, os.environ["QA_PLAN_SHA"], run, attempt)
        summary = ARTIFACT / "verified.json"
        observation = ARTIFACT / "observations.json"
        if command == "confirm":
            verdict = read_json(ARTIFACT / "verdict.json", REPORT_LIMIT)
            approvals = github_api(f"actions/runs/{run}/approvals")
            confirm_pr(plan, verdict, os.environ["QA_FINGERPRINT"], approvals, int(os.environ["GITHUB_ACTOR_ID"]))
        elif command == "collect":
            verified = check_results(plan)
            summary.write_bytes(canonical(verified))
            write_summary(plan, verified, verified["receipts"])
        elif command == "observe":
            observation.write_bytes(canonical(observe(plan, read_json(summary, REPORT_LIMIT))))
        else:
            finalize(plan, read_json(summary, REPORT_LIMIT), read_json(observation))
    else:
        raise ValueError("Unknown controller phase")


if __name__ == "__main__":
    main()
