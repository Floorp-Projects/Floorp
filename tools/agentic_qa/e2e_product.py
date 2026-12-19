# SPDX-License-Identifier: MPL-2.0
"""Experimental push-only PR browser trial. No approval, signing or status output."""
import asyncio
import os
from pathlib import Path
import re
import sys

import cases
import contract
import design_schema
import mira_worker
import pr_build
import product
import transport
from cases import require
from contract import canonical, digest, positive, read_json
from controller import pr_changes
from evidence_summary import write_summary


def assemble(source, changes, run, attempt, workflow_head):
    design = source["design"]
    design_schema.validate_design(design, changes)
    builds = source["candidates"]
    require(set(builds) == cases.PR and all(
        b["target"] == t and b["head"] == source["head"] and b["run"] == source["source_run"]
        for t, b in builds.items()), "Candidate identity mismatch")
    # Run generated cases first so failures in unrelated regressions cannot
    # prevent capture. Preserve the designer's OS assignments exactly.
    generated = [design_schema.compile_case(item) for item in design["cases"]]
    extra = read_json(Path(__file__).with_name("e2e_follow.json"))
    require(extra["head"] == source["head"] and extra["source_run"] == 50484071835
            and extra["trigger"] == generated[0]["key"] + "/0-s6.png", "Wrong observed probe")
    design_schema.validate_steps(extra["steps"])
    follow = design_schema.compile_case(dict(id="follow-up", targets=["linux-x64"], steps=extra["steps"],
        path="observations", line=digest(extra), rationale="Check cross-window changes in the opposite direction"))
    follow["key"] = "explore.follow-up"
    generated.append(follow)
    fixed = [c for c in cases.local() if "pr" in c["modes"]]
    batch = generated + [c for c in fixed if c["automation"] != "device"]
    require(len({c["key"] for c in batch}) == len(batch) <= 48, "Invalid case inventory")
    return dict(source, mode="pr-trial", run=run, attempt=attempt, workflow_head=workflow_head,
                cases=batch, device_not_run=[
                    dict(key=c["key"], targets=[t for t in c["targets"] if t in builds],
                         required=c["required"], case=digest(c))
                    for c in fixed if c["automation"] == "device"])


def resolve():
    source = read_json(Path(__file__).with_name("e2e_plan.json"))
    require(set(source) == {"pr", "head", "base", "source_run", "candidates", "design"}
            and positive(source["pr"]) and positive(source["source_run"])
            and all(re.fullmatch("[0-9a-f]{40}", source[k]) for k in ("base", "head"))
            and source["base"] != source["head"], "Invalid trial source")
    base, head = source["base"], source["head"]
    require(pr_build.current_main() == base, "Trial base superseded")
    builds, pr, _ = pr_build.resolve_for_base(source["pr"], source["source_run"], base)
    require(pr["head"]["sha"] == head and canonical(builds) == canonical(source["candidates"]),
            "Candidate run, attempt, head or artifact changed")
    changes = pr_changes(source["pr"], pr)

    async def get(endpoint):
        return pr_build.github_api(endpoint)

    asyncio.run(mira_worker.restore_patch(get, changes, base, head,
                                         {c["filename"]: c["sha"] for c in changes}))
    fresh = pr_build.github_api(f"pulls/{source['pr']}")
    require(fresh["state"] == "open" and fresh["head"]["sha"] == head
            and pr_build.current_main() == base, "Superseded during comparison")
    return assemble(source, changes, int(os.environ["GITHUB_RUN_ID"]),
                    int(os.environ["GITHUB_RUN_ATTEMPT"]), os.environ["GITHUB_SHA"])


def generated_report(plan, roots, receipts):
    # Verify generated traces even when aggregate() will reject a fixed
    # regression. Never copy arbitrary observations or failure text to Markdown.
    records = []
    for target, root in sorted(roots.items()):
        require(canonical(read_json(root / "trial.json")) == canonical(plan), "Wrong trial archive")
        rows = read_json(root / "results.json")
        used, builds = set(), {}
        for case in contract.batch(plan, target):
            if case["automation"] != "generated":
                continue
            row, = [r for r in rows if r["key"] == case["key"]]
            identity = contract.binding(plan, target, case)
            require(all(canonical(row[k]) == canonical(v) for k, v in identity.items()),
                    "Unbound generated result")
            status = row["status"]
            require(status in {"pass", "fail", "blocked"}, "Unknown generated status")
            if status == "pass":
                build = plan["candidates"][target]
                require(positive(row["duration_ms"]) and row["build_id"] == build["build_id"]
                        and row["version"] == build["version"], "Generated build mismatch")
                contract.check_proof(row, case, root, used, builds, identity)
            else:
                contract.check_log(row, case, root, used, identity)
            records.append((target, case["key"], status, len(case["steps"]), digest(identity)))
    require(records, "No generated checks")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as out:
        print("## PR design experiment (trial only)", file=out)
        print(f"PR #{plan['pr']} at `{plan['head']}`, source run {plan['source_run']}, "
              f"design SHA-256 `{digest(plan['design'])}`. Device cases excluded.", file=out)
        print("\n| Target | Case | Status | Planned steps | Evidence ID | Binding SHA-256 |", file=out)
        print("|---|---|---|---:|---:|---|", file=out)
        for target, key, status, count, binding in records:
            print(f"| {target} | {key} | {status} | {count} | {receipts[target]['artifact']} | "
                  f"`{binding}` |", file=out)
        print(file=out)


def main():
    require(os.environ["GITHUB_REPOSITORY"] == pr_build.REPOSITORY
            and os.environ["GITHUB_EVENT_NAME"] == "push"
            and os.environ["GITHUB_REF"] == "refs/heads/qa/probe-response-diagnostic", "Wrong experiment branch")
    plan = resolve()
    if sys.argv[1] == "prepare":
        product.WORK.mkdir(parents=True, exist_ok=True)
        contract.write_plan(product.WORK / "plan.json", plan)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
            print(f"plan_sha={digest(plan)}", file=out)
        return
    require(sys.argv[1] == "verify" and digest(plan) == os.environ["QA_PLAN_SHA"], "Trial changed")
    roots, receipts = transport.fetch_results(plan, product.WORK / "results")
    generated_report(plan, roots, receipts)
    report = contract.aggregate(plan, roots)
    require(all(r["status"] == "pass" for r in report["results"]), "Incomplete trial")
    require(transport.receipts(transport.result_artifacts(plan)) == receipts, "Evidence changed")
    write_summary(plan, report, receipts)


if __name__ == "__main__":
    main()
