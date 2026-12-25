# SPDX-License-Identifier: MPL-2.0
"""Validate untrusted PR measurements. This does not issue a QA verdict."""
from pathlib import Path
import re
import time
from tempfile import TemporaryDirectory

from cases import require
from contract import canonical, positive, read_json
from infra_checks import PROBES
import pr_build
from queue_status import CI, REPOSITORY, SHA, artifact, github_api


PREFIX = REPOSITORY + "/.github/workflows/qa_infrastructure.yml@"


def _pages(endpoint, key, *, deadline=None):
    first = github_api(endpoint, deadline=deadline)
    total = first["total_count"]
    require(positive(total) and total <= 1000, "Missing or excessive integration inventory")
    rows = []
    for offset in range(0, total, 100):
        page = first if not offset else github_api(f"{endpoint}&page={offset // 100 + 1}", deadline=deadline)
        require(page["total_count"] == total and len(page[key]) == min(100, total - offset),
                "Changed integration inventory")
        rows.extend(page[key])
    require(len({row["id"] for row in rows}) == total, "Duplicate integration entries")
    return rows


def inventory(endpoint, *, deadline=None):
    rows = _pages(endpoint, "workflow_runs", deadline=deadline)
    return dict(total_count=len(rows), workflow_runs=rows)


def possibly_current(row, number):
    # Ignore only runs attributable to another PR. Keep ambiguous rows so
    # a newer malformed attempt cannot uncover an older successful one.
    linked = row["pull_requests"]
    owners = {link["number"] for link in linked if positive(link["number"])}
    for ref in row.get("referenced_workflows", []):
        if ref["path"].startswith(PREFIX):
            match = re.fullmatch(r"refs/pull/([1-9][0-9]{0,18})/merge", ref.get("ref") or "")
            if match:
                owners.add(int(match[1]))
    return len(owners) != 1 or number in owners


def select(listing, number, base, head, *, pending=False, deadline=None):
    rows = listing["workflow_runs"]
    require(rows and len(rows) == listing["total_count"] and all(positive(r["id"]) for r in rows),
            "Incomplete infrastructure run inventory")
    owned = [row for row in rows if possibly_current(row, number)]
    require(owned, "No integration run for this PR")
    row = max(owned, key=lambda r: r["id"])
    require(row["path"] == CI and row["event"] == "pull_request"
            and row["repository"]["full_name"] == REPOSITORY
            and row["head_sha"] == head and positive(row["run_attempt"])
            and ((row["status"] == "completed" and row["conclusion"] == "success")
                 or (pending and row["status"] in ("queued", "pending", "in_progress")
                     and row["conclusion"] is None)),
            "Current integration run does not qualify")
    refs = [ref for ref in row["referenced_workflows"] if ref["path"].startswith(PREFIX)]
    require(len(refs) == 1 and re.fullmatch(SHA, refs[0]["sha"])
            and refs[0]["path"] == PREFIX + refs[0]["sha"]
            and refs[0]["ref"] == f"refs/pull/{number}/merge", "Unexpected measurement workflow")
    pr = github_api(f"pulls/{number}", deadline=deadline)
    pr_build.verify_pr_identity(row, pr, number)
    pr_build._merge_binding(pr, row, base, refs[0], deadline=deadline)
    identity = row["id"], row["run_attempt"], refs[0]["sha"]
    return (identity, row["status"]) if pending else identity


def validate(report, base, head, run, attempt, api):
    tree, revision = report.get("tree"), report.get("revision")
    expected = dict(schema=1, event="pull_request", run=run, attempt=attempt, tree=tree,
                    revision=revision, base=base, head=head, probes=dict.fromkeys(PROBES, "pass"))
    require(all(isinstance(s, str) and re.fullmatch(SHA, s) for s in (base, head, tree, revision))
            and base != head and positive(run) and positive(attempt)
            and canonical(report) == canonical(expected), "Incorrect infrastructure measurements")
    merge = api("git/commits/" + revision)
    candidate = api("git/commits/" + head)
    require(merge["sha"] == revision and candidate["sha"] == head
            and [p["sha"] for p in merge["parents"]] == [base, head]
            and merge["tree"]["sha"] == candidate["tree"]["sha"] == tree,
            "Measurements do not cover the proposed tree")
    return tree


def await_run(endpoint, number, base, head):
    identity = None
    deadline = time.monotonic() + 720
    while True:
        rows = inventory(endpoint, deadline=deadline)
        observed, status = select(rows, number, base, head, pending=True, deadline=deadline)
        require(identity is None or identity == observed, "Infrastructure run replaced")
        remaining = deadline - time.monotonic()
        require(remaining > 0, "Infrastructure wait timed out")
        if status == "completed":
            return observed
        identity = observed
        time.sleep(min(30, remaining))


def collect(number, base, head, *, wait=False):
    require(positive(number) and re.fullmatch(SHA, head) and re.fullmatch(SHA, base), "Invalid comparison")
    endpoint = f"actions/workflows/{CI.split('/')[-1]}/runs?event=pull_request&head_sha={head}&per_page=100"
    run, attempt, revision = (await_run(endpoint, number, base, head) if wait else
                              select(inventory(endpoint), number, base, head))
    items = _pages(f"actions/runs/{run}/artifacts?per_page=100", "artifacts")
    name = f"qa-infrastructure-{run}-{attempt}"
    filename = "qa-infrastructure.json"
    with TemporaryDirectory() as root:
        identifier = artifact(items, run, head, name, Path(root), 16384, filename)
        report = read_json(Path(root) / filename, 16384)
    require(report.get("revision") == revision, "Wrong measurement workflow revision")
    tree = validate(report, base, head, run, attempt, github_api)
    require(select(inventory(endpoint), number, base, head) == (run, attempt, revision), "Infrastructure run changed")
    return dict(run=run, attempt=attempt, artifact=identifier, tree=tree)
