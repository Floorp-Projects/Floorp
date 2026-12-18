# SPDX-License-Identifier: MPL-2.0
"""Experimental push-only PR browser trial. No approval, signing or status output."""
import asyncio
import hashlib
import subprocess
import design as protocol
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
    # Retain the exact scenario that exposed the bug, in addition to the
    # independent redesign. Its origin belongs to the previous diff.
    root = Path(__file__).parent
    prior = root / "previous.json"
    require(source["head"] == "ea157952b7d2f18b56c99f7c04c7a4bb939a5de2"
            and hashlib.sha256(prior.read_bytes()).hexdigest() ==
            "b7b729af96eb1141bf63b8cd6606c912c345161bb62e700881cdf1c2b14aa12b", "Wrong regression")
    subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", root / "validation.pub",
                    "-rawin", "-in", prior, "-sigfile", root / "previous.sig"], check=True, timeout=10)
    old = read_json(prior)
    require(old["ok"] is True and old["head"] == "dad889a7f56c98bc94a5c04791a64ad0c06225c5"
            and old["turns"][-1]["verdict"] == "Passed", "Missing regression audit")
    regression, = old["plan"]["cases"]
    design_schema.validate_steps(regression["steps"])
    generated.append(design_schema.compile_case(regression))
    fixed = [c for c in cases.local() if "pr" in c["modes"]]
    batch = generated + [c for c in fixed if c["automation"] != "device"]
    require(len({c["key"] for c in batch}) == len(batch) <= 48, "Invalid case inventory")
    # Additional isolated observation-driven experiment, no gate privileges.
    extra = root / "extra.json"
    subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", root / "validation.pub",
                    "-rawin", "-in", extra, "-sigfile", root / "extra.sig"], check=True, timeout=10)
    follow = read_json(extra)
    require(follow["ok"] is True and follow["audit"] == {"approved": True, "findings": []}
            and follow["input_sha256"] == "9ce9b7faf93a554bcf5a629c3b140b1b548309c3b957484d39f07688ce702a6d"
            and [r["role"] for r in follow["turns"]] == ["design", "audit"], "Wrong follow-up")
    decision = follow["decision"]
    case = dict(design["cases"][0], id="panel-observed-followup", targets=["linux-x64"],
                steps=decision["steps"], rationale=decision["reason"])
    design_schema.validate([case], changes)
    require(all(case["steps"] != prior["steps"] for prior in generated), "Repeated probe")
    batch.insert(len(generated), design_schema.compile_case(case))
    return dict(source, mode="pr-trial", run=run, attempt=attempt, workflow_head=workflow_head,
                cases=batch, device_not_run=[
                    dict(key=c["key"], targets=[t for t in c["targets"] if t in builds],
                         required=c["required"], case=digest(c))
                    for c in fixed if c["automation"] == "device"])


def validate_receipt(source, changes, pr):
    root = Path(__file__).parent
    record = root / "validation.json"
    pub = root / "validation.pub"
    require(pub.read_text("ascii").strip().splitlines() == [
        "-----BEGIN PUBLIC KEY-----", "MCowBQYDK2VwAyEA7qJrHK248VcmrnMQ9dvbFnvaDp1wgx+shR7mjORJ9Y0=",
        "-----END PUBLIC KEY-----"], "Different staging authority")
    subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", pub,
                    "-rawin", "-in", record, "-sigfile", root / "validation.sig"], check=True, timeout=10)
    review = read_json(record)
    require(source["pr"] == 3366 and review["ok"] is True
            and review["head"] == source["head"] and review["base"] == source["base"]
            and canonical(review["plan"]) == canonical(source["design"]), "Unaudited design")
    turns = review["turns"]
    require(turns[-1]["role"] == "review" and turns[-1]["verdict"] == "Passed"
            and len([t for t in turns if t["role"] == "design"]) == review["plan"]["rounds"]
            and [t for t in turns if t["role"] == "design"][-1]["cases"] == review["plan"]["cases"],
            "No accepted review")
    paths = read_json(root / "validation-files.json")
    require(0 < len(paths) <= 72 and all(re.fullmatch(r"[a-zA-Z0-9_.@/-]+", p)
            and ".." not in p and not p.startswith("/") for p in paths), "Unexpected input path")
    files = {path: pr_build._source(path, source["head"]).decode() for path in paths}
    snapshot = dict(changes=[{k: c[k] for k in ("filename", "status", "patch", "additions", "deletions")}
                             for c in changes], head=source["head"], base=source["base"], files=files,
                    description=pr["title"] + "\n" + (pr["body"] or ""))
    require(hashlib.sha256(protocol._dump(snapshot).encode()).hexdigest() == review["input_sha256"],
            "Description, comparison or associated evidence changed")


def comparison_is_current(base, head):
    main = pr_build.current_main()
    if base == main:
        return True
    # Historical reproduction only. The first candidate predates #3364.
    # Pin both commits and the intervening Daylight change. It can only fail.
    return (base == "37451f66f14cfb775ab8a68af6dedb1bddff3345"
            and head == "dad889a7f56c98bc94a5c04791a64ad0c06225c5"
            and main == "18bac4e7fb9c151f422616cab4a5ea54b3970257")


def resolve():
    source = read_json(Path(__file__).with_name("e2e_plan.json"))
    require(set(source) == {"pr", "head", "base", "source_run", "candidates", "design"}
            and positive(source["pr"]) and positive(source["source_run"])
            and all(re.fullmatch("[0-9a-f]{40}", source[k]) for k in ("base", "head"))
            and source["base"] != source["head"], "Invalid trial source")
    base, head = source["base"], source["head"]
    require(comparison_is_current(base, head), "Trial base superseded")
    builds, pr, _ = pr_build.resolve_for_base(source["pr"], source["source_run"], base)
    require(pr["head"]["sha"] == head and canonical(builds) == canonical(source["candidates"]),
            "Candidate run, attempt, head or artifact changed")
    changes = pr_changes(source["pr"], pr)

    async def get(endpoint):
        return pr_build.github_api(endpoint)

    asyncio.run(mira_worker.restore_patch(get, changes, base, head,
                                         {c["filename"]: c["sha"] for c in changes}))
    validate_receipt(source, changes, pr)
    fresh = pr_build.github_api(f"pulls/{source['pr']}")
    require(fresh["state"] == "open" and fresh["head"]["sha"] == head
            and comparison_is_current(base, head), "Superseded during comparison")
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
            and os.environ["GITHUB_REF"] == "refs/heads/qa/design-evidence", "Wrong experiment branch")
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
    require(pr_build.current_main() == plan["base"], "Historic run cannot pass")
    write_summary(plan, report, receipts)


if __name__ == "__main__":
    main()
