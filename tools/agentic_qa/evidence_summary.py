# SPDX-License-Identifier: MPL-2.0
"""Show the verified package and evidence pairs in the Actions run."""
import os

from contract import digest, execution_targets
from pr_build import REPOSITORY


def write_summary(plan, report, receipts):
    path = os.getenv("GITHUB_STEP_SUMMARY")
    if not path:
        return
    heading = {
        "pr-trial": "Unaudited PR trial",
        "release-trial": "Unaudited trial of published Stable packages",
        "pr": "PR observations before final review",
        "stable": "Stable observations before final review",
    }[plan["mode"]]
    runs = f"https://github.com/{REPOSITORY}/actions/runs"
    run = plan["run"]
    # Only identifiers from the frozen plan and verified archive metadata
    # belong here. Do not render browser output or raw evidence in Markdown.
    with open(path, "a", encoding="utf-8") as out:
        print(f"## {heading}\n", file=out)
        if plan["mode"] == "pr" and plan["audit"].get("daylight_excluded"):
            print("Daylight excluded by signed independent review", plan["audit"]["review_id"],
                  ", ".join(plan["audit"]["daylight_excluded"]), file=out)
        print("These observations do not authorize a merge or publication.\n", file=out)
        print(f"- Tested build `{plan['head']}`", file=out)
        if plan.get("workflow_head", plan["head"]) != plan["head"]:
            print(f"- Trial implementation `{plan['workflow_head']}`", file=out)
        previous = plan["candidates"]["linux-x64"].get("previous")
        if previous:
            print(f"- Previous Stable `{previous['head']}`", file=out)
        comparison = plan.get("audit", {}).get("comparison")
        if comparison and plan["mode"] == "stable":
            print(f"- Stable comparison `{comparison['digest']}` "
                  f"({comparison['paths']} paths, {comparison['excerpts']} patch excerpts)", file=out)
        print(f"- [Run {run}, attempt {plan['attempt']}]({runs}/{run}/attempts/{plan['attempt']})", file=out)
        print(f"- Plan SHA-256 `{digest(plan)}`", file=out)
        unrun = plan.get("device_not_run", []) if plan["mode"] in ("pr-trial", "release-trial") else []
        for case in unrun:
            label = "Required" if case["required"] else "Optional"
            print(f"- **{label} device case not run** `{case['key']}` on {', '.join(case['targets'])}", file=out)
        print(f"- Optional results to investigate {len(report['investigate'])}\n", file=out)
        print("| Target | Package | BuildID | Automatic passes / all cases | Passed case time (ms) | Evidence ZIP |",
              file=out)
        print("| --- | --- | --- | ---: | ---: | --- |", file=out)
        for target in sorted(execution_targets(plan)):
            build = plan["candidates"][target]
            rows = [r for r in report["results"] if r["target"] == target]
            total = len(rows) + sum(target in case["targets"] for case in unrun)
            passed = [r for r in rows if r["status"] == "pass"]
            elapsed = sum(r["duration_ms"] for r in passed)
            if "artifact" in build:
                package = f"[{build['artifact']}]({runs}/{build['run']}/artifacts/{build['artifact']})"
            else:
                package = f"Release asset {build['asset']}"
            archive = receipts[target]["artifact"]
            print(f"| {target} | {package} | {build['build_id']} | {len(passed)} / {total} | "
                  f"{elapsed} | [{archive}]({runs}/{run}/artifacts/{archive}) |", file=out)
        print("\n<details>\n<summary>Evidence SHA-256</summary>\n", file=out)
        for target, receipt in sorted(receipts.items()):
            print(f"- {target} `{receipt['digest']}`", file=out)
        for label, ref in sorted(report.get("devices", {}).items()):
            print(f"- {label} [{ref['artifact']}]({runs}/{ref['run']}/artifacts/{ref['artifact']}) "
                  f"`{ref['digest']}`", file=out)
        print("\n</details>", file=out)
