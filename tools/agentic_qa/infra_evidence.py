# SPDX-License-Identifier: MPL-2.0
"""Validate untrusted PR measurements. This does not issue a QA verdict."""
from pathlib import Path
import re
import time
from tempfile import TemporaryDirectory

from cases import require
from contract import canonical, positive, read_json
from infra_checks import PROBES
from queue_status import CI, REPOSITORY, SHA, artifact, github_api


def select(listing, number, base, head, *, pending=False):
    rows = listing["workflow_runs"]
    require(rows and len(rows) == listing["total_count"] and all(positive(r["id"]) for r in rows),
            "Incomplete infrastructure run inventory")
    row = max(rows, key=lambda r: r["id"])
    prs = row["pull_requests"]
    require(row["path"] == CI and row["event"] == "pull_request"
            and row["repository"]["full_name"] == row["head_repository"]["full_name"] == REPOSITORY
            and row["head_sha"] == head and len(prs) == 1 and prs[0]["number"] == number
            and prs[0]["base"]["ref"] == "main" and prs[0]["base"]["sha"] == base
            and prs[0]["head"]["sha"] == head and positive(row["run_attempt"])
            and ((row["status"] == "completed" and row["conclusion"] == "success")
                 or (pending and row["status"] in ("queued", "pending", "in_progress")
                     and row["conclusion"] is None)),
            "Current integration run does not qualify")
    prefix = REPOSITORY + "/.github/workflows/qa_infrastructure.yml@"
    refs = [ref for ref in row["referenced_workflows"] if ref["path"].startswith(prefix)]
    require(len(refs) == 1 and re.fullmatch(SHA, refs[0]["sha"])
            and refs[0]["path"] == prefix + refs[0]["sha"]
            and refs[0]["ref"] == f"refs/pull/{number}/merge", "Unexpected measurement workflow")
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
        observed, status = select(github_api(endpoint), number, base, head, pending=True)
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
                              select(github_api(endpoint), number, base, head))
    items = github_api(f"actions/runs/{run}/artifacts?per_page=100")
    require(len(items["artifacts"]) == items["total_count"], "Incomplete infrastructure artifacts")
    name = f"qa-infrastructure-{run}-{attempt}"
    filename = "qa-infrastructure.json"
    with TemporaryDirectory() as root:
        identifier = artifact(items["artifacts"], run, head, name, Path(root), 16384, filename)
        report = read_json(Path(root) / filename, 16384)
    require(report.get("revision") == revision, "Wrong measurement workflow revision")
    tree = validate(report, base, head, run, attempt, github_api)
    require(select(github_api(endpoint), number, base, head) == (run, attempt, revision), "Infrastructure run changed")
    return dict(run=run, attempt=attempt, artifact=identifier, tree=tree)
