# SPDX-License-Identifier: MPL-2.0
"""The CI controller owns the plan. Browser jobs can only supply observations."""
import base64
import hashlib
import json
from pathlib import Path
import re
import struct
import zlib

from cases import COMMON, OPERATIONS, PR, STABLE, require

RUNNERS = {
    "linux-x64": "ubuntu-24.04",
    "linux-arm64": "ubuntu-24.04-arm",
    "macos-x64": "macos-15-intel",
    "macos-arm64": "macos-15",
    "windows-x64": "windows-2025",
}


def canonical(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def read_json(path: Path, limit=1024 * 1024):
    def unique(pairs):
        require(len(dict(pairs)) == len(pairs), "Repeated JSON field")
        return dict(pairs)

    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= limit,
            "Missing or oversized JSON file")
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def positive(value):
    return type(value) is int and value > 0


def check_plan(plan, expected, run, attempt):
    require(digest(plan) == expected and positive(plan.get("schema")) and plan["schema"] == 1, "Plan changed")
    require(positive(plan["run"]) and positive(plan["attempt"]) and (plan["run"], plan["attempt"]) == (run, attempt), "Stale QA attempt")
    mode = plan["mode"]
    require(mode in {"pr", "stable"}, "A trial cannot qualify a candidate")
    targets = PR if mode == "pr" else STABLE
    require(set(plan["candidates"]) == targets and re.fullmatch("[a-f0-9]{40}", plan["head"]),
            "Incomplete candidate matrix")
    for target, build in plan["candidates"].items():
        require(build["target"] == target and build["head"] == plan["head"]
                and all(positive(build[k]) for k in ("artifact", "run", "attempt"))
                and re.fullmatch("[a-f0-9]{64}", build["digest"])
                and re.fullmatch(r"[0-9]+(?:\.[0-9]+){2}", build.get("floorp_version", ""))
                and re.fullmatch("[0-9]{14}", build["build_id"]) and build["version"],
                "Invalid candidate identity")
        if mode == "stable":
            require((build["run"], build["attempt"]) == (run, attempt)
                    and build["previous"]["head"] == plan["base"] and build["sha256"],
                    "Unverified Stable lineage")
    items, audit = plan["cases"], plan["audit"]
    keys = {item["key"] for item in items}
    require(len(keys) == len(items) <= 48 and all(
        key in keys for key, (modes, _) in COMMON.items() if mode in modes
    ), "Missing or duplicate cases")
    require(audit["head"] == plan["head"] and audit["approved"] is True
            and audit["findings"] == [] and audit["digest"] == digest(items)
            and audit["candidates"] == digest(plan["candidates"]), "Audit does not cover plan")
    if mode == "pr":
        require(positive(audit["review_id"]) and positive(plan["pr"]), "Missing dedicated review")
    else:
        sessions = [audit["author"], audit["reviewer"], plan["executor"]]
        require(all(sessions) and len(set(sessions)) == len(sessions), "Independent sessions required")


def binding(plan, target, item):
    return {
        "plan": digest(plan), "run": plan["run"], "attempt": plan["attempt"],
        "target": target, "candidate": plan["candidates"][target],
        "key": item["key"], "case_digest": digest(item), "expect": item["expect"],
    }


def png(data):
    """Validate bounded PNG framing and checksums without rendering product data."""
    require(data[:8] == b"\x89PNG\r\n\x1a\n", "Expected a screenshot")
    pos, pixels = 8, False
    while pos + 12 <= len(data):
        size, kind = struct.unpack(">I4s", data[pos:pos + 8])
        end = pos + size + 12
        require(end <= len(data) and zlib.crc32(data[pos + 4:end - 4]) ==
                int.from_bytes(data[end - 4:end], "big"), "Invalid screenshot chunk")
        if pos == 8:
            require(kind == b"IHDR" and size == 13 and all(
                64 <= n <= 8192 for n in struct.unpack(">II", data[16:24])
            ), "Invalid screenshot dimensions")
        pixels |= kind == b"IDAT" and size > 0
        if kind == b"IEND":
            require(end == len(data) and size == 0 and pixels, "Incomplete screenshot")
            return
        pos = end
    raise ValueError("Truncated screenshot")


def proof_file(root, name):
    require(re.fullmatch(r"[A-Za-z0-9_-]{1,96}\.(png|json)", name) and name != "results.json",
            "Invalid evidence path")
    path = root / name
    require(not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= 8 * 1024**2,
            "Invalid evidence file")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def batch(plan, target):
    items = {c["key"]: c for c in plan["cases"]}
    ordered = [items[k] for k in plan.get("order", items)]
    if "exploration" in plan:
        ordered.append(plan["exploration"])
    return [item for item in ordered if target in item["targets"]]


def record(plan, target, rows, root):
    items = {case["key"]: case for case in batch(plan, target)}
    for row in rows:
        item = items[row["key"]]
        row.update(binding(plan, target, item))
        row["evidence"] = {name: proof_file(root, name) for name in row["evidence"]}
    for item in items.values():
        if item["automation"] == "manual":
            rows.append(dict(binding(plan, target, item), status="manual-required",
                             observed={}, duration_ms=0, evidence={}))
    (root / "results.json").write_bytes(canonical(rows))


def check_proof(row, item, root, used, builds):
    require(isinstance(row["evidence"], dict), "Invalid evidence list")
    logs = []
    pictures = 0
    for name, sha in row["evidence"].items():
        require(name not in used and proof_file(root, name) == sha, "Reused or altered evidence")
        used.add(name)
        if name.endswith(".png"):
            png((root / name).read_bytes())
            pictures += 1
        else:
            logs.append(read_json(root / name))
    require(pictures and len(logs) == 1, "Expected screenshots and one action log")
    log = logs[0]
    require(log["steps"] == item["steps"] and all(
        canonical(log[k]) == canonical(row[k])
        for k in ("key", "observed", "version", "build_id", "status", "duration_ms")
    ), "Action log is inconsistent")
    require(set(log["evidence"]) == set(row["evidence"]), "Incorrect evidence index")
    events = iter(log["events"])
    build = row["candidate"]
    abi = "aarch64" if row["target"].endswith("arm64") else "x86_64"

    def boot(expected):
        actual = next(events, {}).get("boot", {})
        require(actual.get("abi") == abi and actual.get("version") == expected["version"]
                and actual.get("build_id") == actual.get("platform_id") == expected["build_id"]
                and actual.get("floorp_version") == expected["floorp_version"]
                and re.fullmatch(r"[0-9a-f-]{36}", actual.get("build_id2", "")) and ("build_id2" not in expected
                or expected["build_id2"] == actual["build_id2"]), "Wrong running build")
        # The unsigned package has no release manifest. Its generated BuildID2
        # must still be identical across every launch of the same artifact.
        require(builds.setdefault(expected["head"], actual["build_id2"]) == actual["build_id2"],
                "Inconsistent Floorp BuildID2")
        return actual["build_id2"]

    first = boot(build["previous"] if "update" in item["steps"] else build)
    boots = 1
    for step in item["steps"]:
        if step in ("restart", "update"):
            require(canonical(next(events, None)) == b'{"exit":0}', "Missing clean shutdown")
            if "prefs" in item["steps"][:item["steps"].index(step)]:
                require(re.fullmatch("[0-9a-f]{64}", next(events, {}).get("session_sha256", "")),
                        "Missing persisted session")
            require((boot(build) != first) == (step == "update"), "Unexpected build transition")
            boots += 1
        expected = {"step": step, "observed": dict.fromkeys(OPERATIONS[step], True)}
        require(canonical(next(events, None)) == canonical(expected), "Missing or failed operation")
    require(pictures == boots and canonical(list(events)) == b'[{"exit":0}]', "Incomplete shutdown evidence")


def manual_confirmation(plan, target, item, comments, maintainers):
    """Use GitHub-authored comment metadata, never a runner-supplied reviewer identity."""
    matches = []
    for comment in comments:
        if (comment["user"]["id"] not in maintainers or comment["user"]["type"] != "User"
                or comment["commit_id"] != plan["head"] or not comment["body"].startswith(("floorp-qa-v1\n", "floorp-qa-v1\r\n"))):
            continue
        data = json.loads(comment["body"].split("\n", 1)[1])
        if data["binding"] != digest(binding(plan, target, item)):
            continue
        require(comment["created_at"] == comment["updated_at"] and data["status"] == "pass"
                and isinstance(data["observed"], str) and 12 <= len(data["observed"].strip()) <= 2048,
                "Invalid manual observation")
        png(base64.b64decode(data["screenshot"], validate=True))
        matches.append({"user": comment["user"]["id"], "comment": comment["id"], **{
            k: data[k] for k in ("binding", "observed", "screenshot")
        }})
    require(len(matches) == 1, "Missing or ambiguous maintainer confirmation")
    return matches[0]


def aggregate(plan, roots, comments=(), maintainers=()):
    """Check the entire Cartesian obligation set against a previously verified plan."""
    require(set(roots) == set(plan["candidates"]), "Incomplete runner set")
    summary = {"results": [], "manual": [], "investigate": []}
    for target, root in roots.items():
        todo = {case["key"]: case for case in batch(plan, target)}
        build = plan["candidates"][target]
        used, builds = set(), {}
        for row in read_json(root / "results.json"):
            item = todo.pop(row["key"], None)
            require(item is not None, "Duplicate or unplanned result")
            identity = binding(plan, target, item)
            require(all(canonical(row[k]) == canonical(v) for k, v in identity.items()),
                    "Result does not match frozen identity")
            status = row["status"]
            require(status in {"blocked", "manual-required", "fail", "pass"}, "Unknown result")
            if status == "fail":
                raise ValueError("Product failure requires correction and a new run")
            if status == "pass":
                require(item["automation"] == "auto" and positive(row["duration_ms"])
                        and (row["version"], row["build_id"]) == (build["version"], build["build_id"])
                        and canonical(row["observed"]) == canonical(item["expect"]),
                        "Measured values differ from the audited expectation")
                check_proof(row, item, root, used, builds)
            elif item["required"]:
                require(status == "manual-required" and item["automation"] == "manual"
                        or status == "blocked" and row.get("reason") == "environment"
                        and not row.get("observed") and all(
                            not row.get(field) or row[field] == build[field] for field in ("version", "build_id")
                        ), "No manual override for ambiguous execution")
                summary["manual"].append(manual_confirmation(plan, target, item, comments, maintainers))
            else:
                summary["investigate"].append([target, item["key"], status])
            summary["results"].append({
                k: row[k] for k in ("target", "key", "duration_ms", "status", "observed")
            })
        require(not todo, "Missing planned results")
    return summary
