# SPDX-License-Identifier: MPL-2.0
"""Unprivileged download and browser phases, also used for non-qualifying trials."""
import os
from pathlib import Path
import sys

import cases
from contract import aggregate, batch, canonical, check_plan, read_json, record, require
import pr_build
import stable
from transport import fetch_package, PACKAGES, verify_package, unpack, LIMIT

WORK = Path("_dist/agentic-qa")
OUTPUT = WORK / "evidence"


def trial(kind, target, run, attempt):
    # Deliberately lacks approval. This data can never satisfy check_plan().
    if kind == "release-trial":
        build = stable.previous("v12.21.5")[target]
        build.update(target=target, previous=stable.previous("v12.21.4")[target])
        mode = "stable"
    elif kind == "pr-trial":
        event = read_json(Path(os.environ["GITHUB_EVENT_PATH"]))
        pr = event["pull_request"]
        metadata = pr_build.github_api(f"actions/runs/{run}")
        listing = pr_build.github_api(f"actions/runs/{run}/artifacts?per_page=100")
        require(metadata["head_sha"] == pr["head"]["sha"] and metadata["run_attempt"] == attempt,
                "PR trial target changed")
        lock = read_json(Path("floorp-runtime.lock.json"))
        build = pr_build._candidates(pr, metadata, listing, lock)[target]
        mode = "pr"
    else:
        raise ValueError("Unknown trial")
    return dict(mode=kind, run=run, attempt=attempt, head=build["head"], candidates={target: build},
                cases=[c for c in cases.local() if mode in c["modes"] and c["automation"] == "auto"])


def main():
    run, attempt = int(os.environ["GITHUB_RUN_ID"]), int(os.environ["GITHUB_RUN_ATTEMPT"])
    kind, target = os.environ["QA_KIND"], os.environ["QA_TARGET"]
    fetch = sys.argv[1] == "fetch"
    if kind == "gate":
        plan = read_json(WORK / "plan.json")
        check_plan(plan, os.environ["QA_PLAN_SHA"], run, attempt)
    elif fetch:
        plan = trial(kind, target, run, attempt)
        WORK.mkdir(parents=True, exist_ok=True)
        (WORK / "plan.json").write_bytes(canonical(plan))
    else:
        plan = read_json(WORK / "plan.json")

    build = plan["candidates"][target]
    if fetch:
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
    automated = [case for case in batch(plan, target) if case["automation"] == "auto"]
    rows = browser.execute(package, prior, build, automated, OUTPUT)
    record(plan, target, rows, OUTPUT)
    if kind != "gate":
        (OUTPUT / "trial.json").write_bytes(canonical(plan))
        aggregate(plan, {target: OUTPUT})
        print(f"Trial only. {len(rows)} checks on {target} for {build['head']}, BuildID {build['build_id']}")


if __name__ == "__main__":
    main()
