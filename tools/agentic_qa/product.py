# SPDX-License-Identifier: MPL-2.0
"""Unprivileged download and browser phases, also used for non-qualifying trials."""
import os
from pathlib import Path
import sys

import cases
from contract import aggregate, batch, binding, canonical, check_plan, digest, execution_targets, write_plan, read_json, record, require
from evidence_summary import write_summary
import pr_build
import stable
from transport import fetch_package, fetch_results, PACKAGES, verify_package, unpack, LIMIT

WORK = Path("_dist/agentic-qa")
OUTPUT = WORK / "evidence"


def trial(kind, run, attempt):
    # Deliberately lacks approval. This data can never satisfy check_plan().
    pr = read_json(Path(os.environ["GITHUB_EVENT_PATH"]))["pull_request"]
    if kind == "release-trial":
        builds = stable.previous("v12.21.5")
        previous = stable.previous("v12.21.4")
        for target, build in builds.items():
            build.update(previous=previous[target])
        mode = "stable"
    elif kind == "pr-trial":
        metadata = pr_build.github_api(f"actions/runs/{run}")
        listing = pr_build.github_api(f"actions/runs/{run}/artifacts?per_page=100")
        require(metadata["head_sha"] == pr["head"]["sha"] and metadata["run_attempt"] == attempt,
                "PR trial target changed")
        lock = read_json(Path("floorp-runtime.lock.json"))
        version = read_json(Path("package.json"))["version"]
        builds = pr_build._candidates(pr, metadata, listing, lock, version)
        mode = "pr"
    else:
        raise ValueError("Unknown trial")
    selected = [case for case in cases.local() if mode in case["modes"]]
    if kind == "pr-trial":
        # Regress the generated-step interpreter with recorded ACP outputs.
        # Never add replay data to protected plans or count it as a new design.
        import design_schema
        for sample in read_json(Path(__file__).with_name("trial_designs.json")):
            scenario = sample["case"]
            design_schema.validate_steps(scenario["steps"], supplemental=sample.get("supplemental") is True)
            item = design_schema.compile_case(scenario)
            item.update(key=f"replay.{sample['pr']}.{scenario['id']}",
                        source_head=sample["head"], source_base=sample["base"])
            selected.append(item)
    return dict(mode=kind, run=run, attempt=attempt, workflow_head=pr["head"]["sha"],
                head=builds["linux-x64"]["head"], candidates=builds,
                cases=[c for c in selected if c["automation"] != "device"],
                device_not_run=[dict(key=c["key"], targets=[t for t in c["targets"] if t in builds],
                                     required=c["required"], case=digest(c))
                                for c in selected if c["automation"] == "device"])


def main():
    run, attempt = int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"])
    kind, command = os.environ["QA_KIND"], sys.argv[1]
    if command == "trial-plan":
        plan = trial(kind, run, attempt)
        WORK.mkdir(parents=True, exist_ok=True)
        write_plan(WORK / "plan.json", plan)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            print(f"plan_sha={digest(plan)}", file=out)
        return

    plan = read_json(WORK / "plan.json")
    if kind in ("gate", "probe", "supplement"):
        require("probe" in plan and ("feedback" in plan) == (kind != "probe")
                and ("supplement" in plan) == (kind == "supplement"), "Wrong diagnostic phase")
        check_plan(plan, os.environ["QA_PLAN_SHA"], run, attempt)
    else:
        require(kind in ("pr-trial", "release-trial") and plan["mode"] == kind
                and plan["run"] == run and plan["attempt"] == attempt
                and digest(plan) == os.environ["QA_PLAN_SHA"], "Trial plan changed")
        if command == "verify-trial":
            require(plan == trial(kind, run, attempt), "Trial packages or cases changed")
            roots, receipts = fetch_results(plan, WORK / "results")
            report = aggregate(plan, roots)
            require(all(row["status"] == "pass" for row in report["results"]), "Incomplete trial")
            write_summary(plan, report, receipts)
            print("Unaudited trial only.", digest(plan), len(report["results"]), "observations")
            for target, receipt in receipts.items():
                print(target, receipt["artifact"], receipt["digest"])
            return

    require(command in ("run", "fetch", "no-display"), "Unknown product phase")
    if command == "no-display":
        require(sys.platform.startswith("linux") and not os.getenv("DISPLAY") and not os.getenv("MOZ_HEADLESS"),
                "Unexpected display state")
    target = os.environ["QA_TARGET"]
    require(target in execution_targets(plan), "Unexpected product target")
    build = plan["candidates"][target]
    if command == "fetch":
        fetch_package(build, WORK / "current")
        if "previous" in build:
            fetch_package(dict(build["previous"], target=target), WORK / "previous")
        return

    import browser
    require("WINDSURF_API_KEY" not in os.environ and "GH_TOKEN" not in os.environ,
            "Product execution must have no controller credentials")
    package = WORK / "current" / PACKAGES[target]
    prior = WORK / "previous" / PACKAGES[target] if "previous" in build else None
    if "artifact" in build:
        archive = package.parent / "package.zip"
        verify_package(archive, build["digest"])
        package = WORK / "launch" / package.name
        package.parent.mkdir()
        unpack(archive, package.parent, LIMIT, package.name)
    automated = [case for case in batch(plan, target) if case["automation"] != "device"]
    bindings = {case["key"]: digest(binding(plan, target, case)) for case in automated}
    rows = browser.execute(package, prior, build, automated, OUTPUT, bindings,
                           supplemental=kind in ("supplement", "pr-trial"))
    record(plan, target, rows, OUTPUT)
    if kind not in ("gate", "probe", "supplement"):
        (OUTPUT / "trial.json").write_bytes(canonical(plan))
        require(all(row["status"] == "pass" for row in rows), "Incomplete trial")
        print(f"Trial only. {len(rows)} checks on {target} for {build['head']}, BuildID {build['build_id']}")


if __name__ == "__main__":
    main()
