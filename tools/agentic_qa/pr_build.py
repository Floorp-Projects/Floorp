# SPDX-License-Identifier: MPL-2.0
"""Bind unsigned product candidates to a PR. Adapted from Floorp PR #3278.

Only read GitHub metadata and bounded source data. No checkout, extraction or
execution of a build or PR in this job. Verify the ZIP again on the product host.
"""

import base64
import json
from pathlib import Path
import re
import subprocess
import time


REPOSITORY = "Floorp-Projects/Floorp"
ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ".github/workflows/pr_qa_candidate.yml"
PACKAGE = ".github/workflows/package.yml"
PRODUCT = ".github/workflows/agentic_qa_product.yml"
TARGETS = {
    "linux-x64": ("linux-x86_64", "linux", "x86_64"),
    "windows-x64": ("windows-x86_64", "windows", "x86_64"),
    "macos-arm64": ("mac-universal", "macos", "universal"),
}


class MergeBindingMismatch(ValueError):
    """The recorded merge does not bind the current protected base and PR head."""


def github_api(endpoint: str, *, deadline=None):
    timeout = 60 if deadline is None else min(60, deadline - time.monotonic())
    if timeout <= 0:
        raise ValueError("GitHub metadata request timed out")
    try:
        result = subprocess.run(
            ["gh", "api", "--hostname", "github.com", f"repos/{REPOSITORY}/{endpoint}"],
            capture_output=True, check=True, timeout=timeout,
        )
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise ValueError("Could not read GitHub metadata") from error


def _positive(value):
    return type(value) is int and value > 0


def _source(path, sha):
    data = github_api(f"contents/{path}?ref={sha}")
    if (data["path"] != path or data["type"] != "file" or data["encoding"] != "base64"
            or not 0 < data["size"] <= 512 * 1024):
        raise ValueError("Unexpected PR source metadata")
    raw = base64.b64decode(data["content"].replace("\n", ""), validate=True)
    if len(raw) != data["size"]:
        raise ValueError("Truncated PR source")
    return raw


def _packaging(run):
    matches = [entry for entry in run["referenced_workflows"]
               if entry["path"].startswith(f"{REPOSITORY}/{PACKAGE}@")]
    if (len(matches) != 1 or not re.fullmatch("[a-f0-9]{40}", matches[0]["sha"])
            or matches[0]["path"] != f"{REPOSITORY}/{PACKAGE}@{matches[0]['sha']}"):
        raise ValueError("Missing reusable packaging workflow provenance")
    return matches[0]


def _association(run, pr=None):
    if (run["path"] != WORKFLOW or run["event"] != "pull_request"
            or run["repository"]["full_name"] != REPOSITORY):
        raise ValueError("Expected a Floorp PR candidate run")
    refs = run["pull_requests"]
    if not isinstance(refs, list) or len(refs) > 1:
        raise ValueError("Ambiguous GitHub PR association")
    if refs:
        number = refs[0]["number"]
        if not _positive(number):
            raise ValueError("Invalid PR number")
    else:
        # GitHub can omit pull_requests for forks. Do not infer a PR from
        # matching branch names or SHA alone. Pin the actual merge GitHub ran.
        package = _packaging(run)
        ref = re.fullmatch("refs/pull/([1-9][0-9]{0,18})/merge", package["ref"])
        if not ref or run["head_repository"]["id"] == run["repository"]["id"]:
            raise ValueError("Missing GitHub PR association")
        number = int(ref[1])
    if pr is None:
        pr = github_api(f"pulls/{number}")
    verify_pr_identity(run, pr, number)
    if not refs:
        # Even if GitHub reports the merge base on an unlinked fork.
        _merge_binding(pr, run, current_main(), package)
    return number


def verify_pr_identity(run, pr, number):
    """Bind a workflow to its live PR. Callers must also verify the merge revision."""
    refs = run["pull_requests"]
    if (not isinstance(refs, list) or len(refs) > 1
            or (refs and refs[0]["number"] != number)
            or (not refs and run["head_repository"]["id"] == run["repository"]["id"])):
        raise ValueError("Invalid GitHub PR association")
    base, head = pr["base"], pr["head"]
    if (pr["number"] != number or pr["state"] != "open" or base["ref"] != "main"
            or base["repo"]["full_name"] != REPOSITORY or not _positive(base["repo"]["id"])
            or not re.fullmatch("[a-f0-9]{40}", base["sha"])
            or not _positive(head["repo"]["id"]) or not head["ref"]
            or not re.fullmatch("[a-f0-9]{40}", head["sha"])):
        raise ValueError("Expected an open PR against Floorp main")
    if (run["repository"]["id"] != base["repo"]["id"]
            or run["head_repository"]["id"] != head["repo"]["id"]
            or run["head_sha"] != head["sha"] or run["head_branch"] != head["ref"]):
        raise ValueError("Candidate run differs from the current PR head")
    if refs:
        if (refs[0]["head"]["sha"] != head["sha"] or refs[0]["base"]["sha"] != base["sha"]
                or any(refs[0][side]["repo"]["id"] != pr[side]["repo"]["id"]
                       or refs[0][side]["ref"] != pr[side]["ref"] for side in ("head", "base"))):
            raise ValueError("GitHub PR association mismatch")


def associated_pr(run: dict) -> int:
    """Identify the live PR, including when reporting an unsuccessful build."""
    try:
        return _association(run)
    except (KeyError, IndexError, TypeError, AttributeError) as error:
        raise ValueError("Missing or malformed PR association") from error


def current_main():
    branch = github_api("branches/main")
    if (not isinstance(branch, dict) or branch.get("name") != "main"
            or not isinstance(branch.get("commit"), dict)
            or not isinstance(branch["commit"].get("sha"), str)
            or not re.fullmatch("[0-9a-f]{40}", branch["commit"]["sha"])):
        raise ValueError("Cannot confirm the current main branch")
    return branch["commit"]["sha"]


def _merge_binding(pr, run, main, package, *, deadline=None):
    options = {} if deadline is None else {"deadline": deadline}
    # A linked PR and its run can both report the common ancestor as their
    # base even when the package workflow used a new merge against live main.
    head, revision = pr["head"]["sha"], package["sha"]
    if not run["pull_requests"] and revision == head:
        raise ValueError("Missing fork merge")
    if revision != head:
        commit = github_api(f"git/commits/{revision}", **options)
        if (commit["sha"] != revision or
                [p["sha"] for p in commit["parents"]] != [main, head]):
            raise MergeBindingMismatch("Package workflow revision is unrelated to the current PR base and head")
    reported = pr["base"]["sha"]
    if reported == main:
        return ""
    if ((run["pull_requests"] and pr["base"]["repo"]["id"] != pr["head"]["repo"]["id"])
            or package.get("ref") != f"refs/pull/{pr['number']}/merge"
            or revision == head or pr.get("merge_commit_sha") != revision):
        raise ValueError("Missing current PR merge identity")
    comparison = github_api(f"compare/{main}...{head}?per_page=1", **options)
    if (comparison["status"] != "diverged" or not _positive(comparison["behind_by"])
            or not _positive(comparison["ahead_by"]) or comparison["base_commit"]["sha"] != main
            or comparison["merge_base_commit"]["sha"] != reported):
        raise ValueError("Unverified PR common ancestor")
    return f"{main}:{reported}:{revision}"


def _check_run(pr_number, run_id, pr, run, main):
    if (run["id"] != run_id or not _positive(run["run_attempt"])
            or run["status"] != "completed" or run["conclusion"] != "success"
            or _association(run, pr) != pr_number):
        raise ValueError("Expected successful candidate run for the current PR head")
    head = pr["head"]

    # GitHub also lists the reusable product runner when trial jobs exist.
    # Local uses: resolves all of these at the caller's merge revision.
    workflows = run["referenced_workflows"]
    package = _packaging(run)
    revision = package["sha"]
    binding = _merge_binding(pr, run, main, package)
    trusted_paths = [WORKFLOW, PACKAGE]
    if len(workflows) != 1:
        trial = [entry for entry in workflows if entry["path"].startswith(f"{REPOSITORY}/{PRODUCT}@")]
        if len(workflows) != 2 or len(trial) != 1 or trial[0]["sha"] != revision:
            raise ValueError("Unexpected PR candidate workflow revision")
        trusted_paths.append(PRODUCT)
    for path in trusted_paths:
        trusted = (ROOT / path).read_bytes()
        for ref in {revision, head["sha"]}:
            if _source(path, ref) != trusted:
                raise ValueError("Candidate workflow differs from protected main")
    return binding


def _candidates(pr, run, page, lock, floorp_version):
    # Match the same package.json that tools/src/builder.ts uses for __VERSION2__.
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){2}", floorp_version):
        raise ValueError("Invalid Floorp version")
    artifacts = page["artifacts"]
    if not isinstance(artifacts, list) or page["total_count"] != len(artifacts):
        raise ValueError("Incomplete GitHub artifact listing")
    run_id, attempt = run["id"], run["run_attempt"]
    expected = {
        "id": run_id, "repository_id": pr["base"]["repo"]["id"],
        "head_repository_id": pr["head"]["repo"]["id"],
        "head_branch": run["head_branch"], "head_sha": run["head_sha"],
    }
    candidates = {}
    for target, (name, platform, arch) in TARGETS.items():
        filename = f"noraneko-{name}-installer-pr-{run_id}-{attempt}-unsigned"
        matches = [a for a in artifacts if a["name"] == filename]
        if len(matches) != 1:
            raise ValueError(f"Expected exactly one current candidate for {target}")
        item = matches[0]
        if (item["expired"] is not False or not _positive(item["id"])
                or not _positive(item["size_in_bytes"]) or item["size_in_bytes"] > 512 * 1024**2
                or item["created_at"] < run["run_started_at"]
                or not re.fullmatch("sha256:[a-f0-9]{64}", item["digest"])
                or any(item["workflow_run"][key] != value for key, value in expected.items())):
            raise ValueError(f"Invalid artifact provenance for {target}")
        runtime = [row for row in lock["artifacts"]
                   if row["platform"] == platform and row["architecture"] == arch]
        if (len(runtime) != 1 or not re.fullmatch("[0-9]{14}", runtime[0]["buildId"])
                or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,3}", runtime[0]["version"])):
            raise ValueError(f"Invalid locked Runtime identity for {target}")
        candidates[target] = {
            "head": run["head_sha"], "run": run_id, "attempt": attempt, "target": target,
            "artifact": item["id"], "digest": item["digest"][7:],
            "floorp_version": floorp_version, "version": runtime[0]["version"], "build_id": runtime[0]["buildId"],
        }
    if len({row["artifact"] for row in candidates.values()}) != len(TARGETS):
        raise ValueError("Same PR artifact used for different packages")
    return candidates


def resolve_for_base(pr_number: int, run_id: int, main: str) -> tuple[dict, dict, str]:
    """Use the same verified PR snapshot for the scope, author and build checks."""
    if (not _positive(pr_number) or not _positive(run_id) or not isinstance(main, str)
            or not re.fullmatch("[0-9a-f]{40}", main)):
        raise ValueError("Expected positive PR and run IDs and a main SHA")
    try:
        run = github_api(f"actions/runs/{run_id}")
        pr = github_api(f"pulls/{pr_number}")
        binding = _check_run(pr_number, run_id, pr, run, main)
        lock = json.loads(_source("floorp-runtime.lock.json", run["head_sha"]))
        page = github_api(f"actions/runs/{run_id}/artifacts?per_page=100")
        version = json.loads(_source("package.json", run["head_sha"]))["version"]
        return _candidates(pr, run, page, lock, version), pr, binding
    except (KeyError, IndexError, TypeError, AttributeError) as error:
        raise ValueError("Missing or malformed PR candidate metadata") from error


def resolve(pr_number: int, run_id: int) -> dict:
    """Resolve against the current branch even outside the workflow controller."""
    if not _positive(pr_number) or not _positive(run_id):
        raise ValueError("Expected positive PR and run IDs")
    return resolve_for_base(pr_number, run_id, current_main())[0]
