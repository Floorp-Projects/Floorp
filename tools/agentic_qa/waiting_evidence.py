# SPDX-License-Identifier: MPL-2.0
"""Bounded protected evidence for the two distinct PR QA waiting stages."""
from copy import deepcopy
import re
from pathlib import Path
from tempfile import TemporaryDirectory

from cases import require
from contract import canonical, positive, read_json
import transport

LIMIT = 16384
PREFIXES = {"integration": "qa-waiting", "package": "qa-package-waiting"}
CONTEXTS = {"Floorp / Agentic QA", "Floorp / Agentic QA (shadow)"}
SHA = r"[a-f0-9]{40}"
STATUS_PAGES = 10


def status_history(github_api, head):
    """Read a bounded, internally consistent newest-first commit status history."""
    endpoint = f"commits/{head}/statuses?per_page=100"
    rows, seen, first = [], set(), None
    for page in range(1, STATUS_PAGES + 1):
        batch = github_api(endpoint if page == 1 else f"{endpoint}&page={page}")
        require(type(batch) is list and len(batch) <= 100
                and all(isinstance(row, dict) and positive(row.get("id")) for row in batch),
                "Invalid commit status")
        if page == 1:
            first = deepcopy(batch)
        ids = [row["id"] for row in batch]
        require(len(ids) == len(set(ids)) and seen.isdisjoint(ids), "Duplicate commit status")
        seen.update(ids)
        rows.extend(batch)
        if len(batch) < 100:
            if page > 1:
                require(github_api(endpoint) == first, "Changed commit status history")
            return rows
    require(False, "Excessive commit status history")


def marker_name(kind, run, attempt, pr, waiting):
    require(kind in PREFIXES and all(positive(value) for value in (run, attempt, pr, waiting)),
            "Invalid waiting marker")
    return f"{PREFIXES[kind]}-{run}-{attempt}-{pr}-{waiting}"


def parse_marker(name):
    for kind, prefix in PREFIXES.items():
        if not name.startswith(prefix + "-"):
            continue
        parts = name[len(prefix) + 1:].split("-")
        if len(parts) == 4 and all(re.fullmatch(r"[1-9][0-9]*", part) for part in parts):
            run, attempt, pr, waiting = map(int, parts)
            return dict(kind=kind, run=run, attempt=attempt, pr=pr, waiting=waiting)
    return None


def record(kind, run, attempt, base, head, pr, waiting):
    require(kind in PREFIXES and all(positive(value) for value in (run, attempt, pr, waiting))
            and re.fullmatch(SHA, base) and re.fullmatch(SHA, head), "Invalid waiting record")
    return dict(schema=1, mode="waiting", waiting_kind=kind, run=run, attempt=attempt,
                base=base, head=head, pr=pr, waiting=waiting)


def verify(items, expected):
    """Verify the exact immutable waiting artifact, when present and unexpired."""
    kind, run, attempt = expected["waiting_kind"], expected["run"], expected["attempt"]
    pr, waiting, base = expected["pr"], expected["waiting"], expected["base"]
    name = marker_name(kind, run, attempt, pr, waiting)
    matches = [item for item in items if item["name"] == name]
    if not matches:
        return False
    require(len(matches) == 1, "Duplicate waiting evidence")
    item = matches[0]
    if item["expired"]:
        return False
    require(positive(item["id"]) and positive(item["size_in_bytes"]) and item["size_in_bytes"] <= LIMIT
            and item["workflow_run"]["id"] == run and item["workflow_run"]["head_sha"] == base
            and re.fullmatch(r"sha256:[a-f0-9]{64}", item["digest"]), "Unverifiable waiting evidence")
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        archive = root / (name + ".zip")
        transport.download(f"actions/artifacts/{item['id']}/zip", archive, item["digest"][7:], LIMIT)
        require(archive.stat().st_size == item["size_in_bytes"], "Changed waiting evidence archive")
        transport.unpack(archive, root, LIMIT, "waiting.json")
        payload = read_json(root / "waiting.json", LIMIT)
    require(canonical(payload) == canonical(expected), "Unbound waiting evidence")
    return True


def waiting_statuses(rows, target_url):
    """Return immutable waiting statuses for one backing QA run in creation order."""
    entries = []
    for row in rows:
        match = re.fullmatch(r"Waiting for (integration|package) ([1-9][0-9]*)", row.get("description") or "")
        if not match or row.get("target_url") != target_url:
            continue
        creator = row.get("creator") or {}
        require(positive(row.get("id")) and row.get("state") == "pending"
                and row.get("context") in CONTEXTS
                and creator.get("id") == 41898282 and creator.get("login") == "github-actions[bot]",
                "Unexpected waiting status issuer")
        entries.append((row["id"], match[1], int(match[2])))
    require(len({row[0] for row in entries}) == len(entries), "Repeated waiting status ID")
    return sorted(entries)


def transition_allowed(rows, target_url, kind, attempt):
    entries = waiting_statuses(rows, target_url)
    kinds = [entry[1] for entry in entries]
    if not kinds or kinds[-1] != kind:
        return False
    prior = kinds[:-1]
    if attempt == 1:
        return not prior
    if attempt == 2:
        return kind == "integration" and prior == ["package"]
    return False
