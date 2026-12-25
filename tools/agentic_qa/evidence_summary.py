# SPDX-License-Identifier: MPL-2.0
"""Show the verified package and evidence pairs in the Actions run."""
from collections import Counter
from datetime import datetime
import os
import re

from pr_build import REPOSITORY, github_api


def write_summary(plan, report, receipts):
    from contract import digest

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
        previous = plan["candidates"].get("linux-x64", {}).get("previous")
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
        for target, build in sorted(plan["candidates"].items()):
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


# This is diagnostic data, never input to a QA verdict. PR annotations may
# contain arbitrary text; accept only the runner's narrow path syntax.
RECOVERED = re.compile(r"Flaky browser test passed on one fresh-profile retry: "
                       r"(browser-features/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+\.test\.[a-z]+)")
BROWSER_JOBS = {"macos-integration", "Native Runtime / ubuntu-24.04"}


def annotation_path(job):
    prefix = f"https://api.github.com/repos/{REPOSITORY}/check-runs/"
    match = re.fullmatch(re.escape(prefix) + "([1-9][0-9]*)", job["check_run_url"])
    if not match:
        raise ValueError("Invalid check run URL")
    return f"check-runs/{match[1]}/annotations?per_page=100"


def reliability(api=github_api):
    try:
        return _sample(api)
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return "## Browser CI reliability\n\nUnavailable: workflow metadata could not be read."


def _sample(api):
    runs = api("actions/workflows/colocated_runner_test.yml/runs?status=completed&per_page=100")
    samples = [r for r in runs["workflow_runs"] if r["event"] in ("pull_request", "merge_group")][:20]
    files, counts = Counter(), Counter()
    waits = []
    for run in samples:
        try:
            rid = int(run["id"])
            page = api(f"actions/runs/{rid}/jobs?filter=all&per_page=100")
            if page["total_count"] > len(page["jobs"]):
                counts["partial"] += 1
            for job in page["jobs"]:
                if job["name"] not in BROWSER_JOBS or job["conclusion"] == "skipped":
                    continue
                counts["jobs"] += 1
                if job["runner_id"] and job["started_at"] and job["created_at"]:
                    start, created = (datetime.fromisoformat(job[k].replace("Z", "+00:00"))
                                      for k in ("started_at", "created_at"))
                    waits.append(max(0, int((start - created).total_seconds())))
                try:
                    annotations = api(annotation_path(job))
                except (KeyError, ValueError, TypeError):
                    counts["missing"] += 1
                    annotations = []
                if len(annotations) == 100:
                    counts["partial"] += 1
                if not job["runner_id"] and any(
                        a["message"].startswith("The job was not acquired by Runner of type hosted") for a in annotations):
                    counts["unassigned"] += 1
                if job["conclusion"] == "failure":
                    counts["failed"] += 1
                if job["run_attempt"] > 1:
                    counts["reruns"] += 1
                recovered = {m[1] for a in annotations if (m := RECOVERED.fullmatch(a["message"]))
                             and len(m[1]) <= 240}
                files.update(recovered)
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
            counts["incomplete"] += 1
    lines = ["## Browser CI reliability", "",
             f"Latest {len(samples)} completed PR and queue runs, {counts['jobs']} browser job attempts. "
             f"{counts['reruns']} reruns, {counts['unassigned']} unassigned, {counts['failed']} failed.",
             f"Maximum assigned job wait: {max(waits)} s." if waits else "No assigned wait samples.",
             f"Incomplete runs: {counts['incomplete']}. Missing annotation sets: {counts['missing']}.",
             f"Possibly truncated pages: {counts['partial']}. Counts are diagnostic only.",
             "", "| File recovered on retry | Job attempts |", "| --- | ---: |"]
    lines.extend(f"| `{path}` | {n} |" for path, n in files.most_common(30))
    return "\n".join(lines)


if __name__ == "__main__":
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        print(reliability(), file=summary)
