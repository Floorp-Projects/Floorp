# SPDX-License-Identifier: MPL-2.0
"""Select the current PR's Linux candidate using GitHub metadata only."""

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path


REPOSITORY = "Floorp-Projects/Floorp"
PRODUCT_WORKFLOW = ".github/workflows/firefox_product_gate.yml"
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")


class CandidateError(ValueError):
    """The candidate could not be verified."""


def positive_integer(value):
    return type(value) is int and value > 0


def record(value, label):
    if not isinstance(value, dict):
        raise CandidateError(f"Missing or malformed {label}")
    return value


def list_artifacts(pages):
    if not isinstance(pages, list) or not pages:
        raise CandidateError("Missing artifact listing")
    artifacts = []
    counts = []
    for item in pages:
        page = record(item, "artifact page")
        count = page.get("total_count")
        entries = page.get("artifacts")
        if type(count) is not int or count < 0 or not isinstance(entries, list):
            raise CandidateError("Malformed artifact page")
        counts.append(count)
        artifacts.extend(record(entry, "artifact") for entry in entries)
    if any(count != len(artifacts) for count in counts):
        raise CandidateError("Artifact listing is incomplete or changed during pagination")
    return artifacts


def resolve_candidate(pr_number, run_id, pr, run, artifact_pages):
    if not positive_integer(pr_number) or not positive_integer(run_id):
        raise CandidateError("PR number and run ID must be positive integers")
    pr = record(pr, "PR metadata")
    if pr.get("number") != pr_number or pr.get("state") != "open":
        raise CandidateError("The candidate requires the selected open PR")
    base = record(pr.get("base"), "PR base")
    base_repo = record(base.get("repo"), "PR base repository")
    base_id = base_repo.get("id")
    if (
        base.get("ref") != "main"
        or base_repo.get("full_name") != REPOSITORY
        or not positive_integer(base_id)
    ):
        raise CandidateError(f"The PR base must be {REPOSITORY}:main")

    head = record(pr.get("head"), "PR head")
    head_repo = record(head.get("repo"), "PR head repository")
    head_id, head_sha, head_ref = head_repo.get("id"), head.get("sha"), head.get("ref")
    if (
        not positive_integer(head_id)
        or not isinstance(head_sha, str)
        or not SHA.fullmatch(head_sha)
        or not isinstance(head_ref, str)
        or not head_ref
    ):
        raise CandidateError("Missing or malformed current PR head")

    run = record(run, "workflow run")
    run_repo = record(run.get("repository"), "workflow run repository")
    attempt = run.get("run_attempt")
    if (
        run.get("id") != run_id
        or run_repo.get("full_name") != REPOSITORY
        or run_repo.get("id") != base_id
        or run.get("path") != PRODUCT_WORKFLOW
        or run.get("event") != "pull_request"
        or run.get("status") != "completed"
        or run.get("conclusion") != "success"
        or not positive_integer(attempt)
    ):
        raise CandidateError("Expected a completed, successful PR product workflow run")
    run_head = record(run.get("head_repository"), "workflow run head repository")
    if (
        run_head.get("id") != head_id
        or run.get("head_sha") != head_sha
        or run.get("head_branch") != head_ref
    ):
        raise CandidateError("Workflow run does not match the current PR head")
    associations = run.get("pull_requests", [])
    if not isinstance(associations, list):
        raise CandidateError("Malformed workflow run PR associations")
    matches = [
        item for item in associations
        if record(item, "workflow run PR association").get("number") == pr_number
    ]
    if len(matches) != 1:
        raise CandidateError("Workflow run is not uniquely associated with the selected PR")
    associated_base = record(matches[0].get("base"), "associated PR base")
    associated_head = record(matches[0].get("head"), "associated PR head")
    if (
        associated_base.get("ref") != "main"
        or record(associated_base.get("repo"), "associated base repository").get("id") != base_id
        or associated_head.get("ref") != head_ref
        or associated_head.get("sha") != head_sha
        or record(associated_head.get("repo"), "associated head repository").get("id") != head_id
    ):
        raise CandidateError("Workflow run PR association does not match the current PR")

    expected_name = f"product-floorp-{run_id}-{attempt}"
    matches = [
        artifact for artifact in list_artifacts(artifact_pages)
        if artifact.get("name") == expected_name
    ]
    if len(matches) != 1:
        raise CandidateError(f"Expected exactly one candidate artifact named {expected_name}")
    artifact = matches[0]
    artifact_id, digest = artifact.get("id"), artifact.get("digest")
    if (
        artifact.get("expired") is not False
        or not positive_integer(artifact_id)
        or not positive_integer(artifact.get("size_in_bytes"))
    ):
        raise CandidateError("Candidate artifact is expired, empty, or missing its ID")
    if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
        raise CandidateError("Candidate artifact is missing its SHA-256 digest")
    if artifact.get("workflow_run") is not None:
        artifact_run = record(artifact["workflow_run"], "artifact run")
        expected_run = {
            "id": run_id,
            "repository_id": base_id,
            "head_repository_id": head_id,
            "head_branch": head_ref,
            "head_sha": head_sha,
        }
        if any(artifact_run.get(key) != value for key, value in expected_run.items()):
            raise CandidateError("Candidate artifact run does not match the selected PR run")

    return {
        "schema_version": 1,
        "repository": REPOSITORY,
        "pr_number": pr_number,
        "head_sha": head_sha,
        "run_id": run_id,
        "run_attempt": attempt,
        "target": "linux-x64",
        "artifact": {"id": artifact_id, "name": expected_name, "digest": digest},
    }


def github_api(endpoint, *flags):
    try:
        result = subprocess.run(
            ["gh", "api", "--hostname", "github.com", f"repos/{REPOSITORY}/{endpoint}", *flags],
            capture_output=True,
            check=True,
            timeout=60,
        )
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        raise CandidateError(f"Could not read GitHub metadata for {endpoint}") from error


def identifier(value):
    if not re.fullmatch(r"[1-9][0-9]{0,19}", value):
        raise argparse.ArgumentTypeError("expected a positive integer")
    return int(value)


def write_manifest(output, manifest):
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".qa-candidate-", dir=output.parent) as directory:
        temporary = Path(directory) / output.name
        temporary.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        temporary.replace(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pr", type=identifier, required=True)
    parser.add_argument("--run-id", type=identifier, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        run = github_api(f"actions/runs/{args.run_id}")
        pages = github_api(
            f"actions/runs/{args.run_id}/artifacts?per_page=100",
            "--paginate",
            "--slurp",
        )
        pr = github_api(f"pulls/{args.pr}")
        manifest = resolve_candidate(args.pr, args.run_id, pr, run, pages)
        write_manifest(args.output, manifest)
    except (CandidateError, OSError) as error:
        print(f"Cannot select PR QA candidate: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
