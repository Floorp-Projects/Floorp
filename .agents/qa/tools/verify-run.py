#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Check a Floorp QA ledger against its matrix and local evidence."""

import argparse
from collections import Counter
from datetime import datetime
import json
import math
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

import yaml


VERDICTS = ("pass", "fail", "blocked", "manual-required", "skip")
PRIORITIES = ("P0", "P1", "P2")
TIERS = ("L0", "L1", "L2", "L3", "L4")


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate key: {key}")
        result[key] = value
    return result


class MatrixLoader(yaml.SafeLoader):
    pass


MatrixLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
    lambda loader, node: unique_keys(loader.construct_pairs(node, deep=True)),
)


def read_json(text):
    return json.loads(text, object_pairs_hook=unique_keys)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def has_text(value):
    return isinstance(value, str) and bool(value.strip())


def check_evidence(run, name):
    require(has_text(name), "missing evidence path")
    parts = name.split("/")
    require(
        len(parts) > 1 and parts[0] == "evidence"
        and not any(part in ("", ".", "..") for part in parts)
        and "\\" not in name and ":" not in name,
        f"invalid evidence path: {name}",
    )
    evidence_root = run / "evidence"
    path = (run / PurePosixPath(name)).resolve(strict=True)
    require(
        evidence_root.resolve() == evidence_root and path.is_relative_to(evidence_root)
        and path.is_file() and path.stat().st_size > 0,
        f"expected a nonempty file inside evidence/: {name}",
    )


def matrix_items(matrix_path, scope):
    matrix = yaml.load(matrix_path.read_text(encoding="utf-8"), Loader=MatrixLoader)
    require(isinstance(matrix, dict) and matrix.get("area") == matrix_path.stem,
            "matrix area must match the filename")
    target = matrix.get("target")
    require(isinstance(target, dict) and isinstance(target.get("featureCheck"), list)
            and target["featureCheck"] and all(map(has_text, target["featureCheck"])),
            "missing target.featureCheck")
    rows = matrix.get("items")
    require(isinstance(rows, list) and rows, "empty matrix")
    items = {}
    for row in rows:
        require(isinstance(row, dict), "invalid matrix item")
        key = row.get("id")
        require(has_text(key) and key not in items, f"missing or duplicate matrix id: {key}")
        require(row.get("priority") in PRIORITIES and row.get("tier") in TIERS
                and row.get("automation") in ("auto", "semi", "manual")
                and has_text(row.get("spec")) and has_text(row.get("approach")),
                f"{key}: invalid matrix item")
        for flag in ("blocker", "privacy", "security"):
            require(flag not in row or type(row[flag]) is bool, f"{key}: invalid {flag} flag")
        items[key] = row
    if scope in ("all", "P0", "P1"):
        selected = {k: v for k, v in items.items() if scope == "all" or v["priority"] <= scope}
    else:
        ids = scope.split(",")
        require(len(ids) == len(set(ids)) and all(key in items for key in ids),
                f"unknown or duplicate selection: {scope}")
        selected = {key: items[key] for key in ids}
    require(selected, f"empty selection: {scope}")
    return selected


def verify_run(matrix_path, run, scope="all", require_pass="all", expect_source=None):
    run = run.resolve(strict=True)
    items = matrix_items(matrix_path, scope)
    summary = read_json((run / "summary.json").read_text(encoding="utf-8"))
    require(isinstance(summary, dict) and summary.get("area") == matrix_path.stem,
            "summary area does not match the matrix")
    source = summary.get("sourceCommit")
    require(isinstance(source, str) and re.fullmatch(r"[0-9a-f]{40}", source),
            "missing or invalid sourceCommit")
    require(expect_source is None or source == expect_source, "sourceCommit differs from requested revision")
    check_evidence(run, summary.get("featureCheckEvidence"))
    require(has_text((run / "report.md").read_text(encoding="utf-8")), "empty report.md")

    counts = Counter(dict.fromkeys(VERDICTS, 0))
    seen = set()
    outstanding = []
    for index, line in enumerate((run / "verdicts.jsonl").read_text(encoding="utf-8").splitlines(), 1):
        row = read_json(line)
        require(isinstance(row, dict), f"invalid verdict on line {index}")
        key = row.get("id")
        require(has_text(key) and key in items and key not in seen, f"unexpected or duplicate id: {key}")
        item = items[key]
        verdict = row.get("verdict")
        require(verdict in VERDICTS and row.get("tier") == item["tier"], f"{key}: invalid verdict or tier")
        require(has_text(row.get("notes")), f"{key}: missing notes")
        seconds = row.get("durationSec")
        require(type(seconds) in (int, float) and math.isfinite(seconds) and seconds >= 0,
                f"{key}: invalid durationSec")
        stamp = row.get("ts")
        require(has_text(stamp) and datetime.fromisoformat(stamp.replace("Z", "+00:00")).tzinfo is not None,
                f"{key}: expected a timestamp with a time zone")
        evidence = row.get("evidence")
        require(isinstance(evidence, list) and evidence, f"{key}: missing evidence")
        for name in evidence:
            check_evidence(run, name)
        if matrix_path.stem == "feature-host" and key == "FH-01" and verdict == "pass":
            raw = "evidence/FH-01.json"
            require(raw in evidence, f"{key}: missing raw build gate results")
            checker = Path(__file__).with_name("feature-host-gates.mjs")
            result = subprocess.run(["node", str(checker), "--verify", str(run / raw)], capture_output=True)
            require(result.returncode == 0, f"{key}: incomplete or incorrect build gate results")
        if matrix_path.stem == "feature-host" and key == "FH-19" and verdict == "pass":
            raw = "evidence/FH-19-acceptance.json"
            require(raw in evidence, f"{key}: missing raw M3e acceptance report")
            checker = Path(__file__).resolve().parents[3] / "tools/src/hub_panel_menu_m3e_verdict.ts"
            result = subprocess.run(["deno", "run", "--no-config", "--cached-only", "--allow-read",
                                     str(checker), str(run / raw)], capture_output=True, text=True)
            require(result.returncode == 0, f"{key}: M3e did not confirm all cases and cleanup")
        seen.add(key)
        counts[verdict] += 1
        if verdict != "pass" and (
            verdict == "fail" or require_pass == "all" or item["priority"] == "P0"
            or item.get("blocker") is True
        ):
            outstanding.append(f"{key} {verdict}")
    require(seen == items.keys(), f"missing verdicts: {', '.join(sorted(items.keys() - seen))}")
    require(has_text(summary.get("buildId")) or ("buildId" in summary and summary["buildId"] is None
            and counts["blocked"] == len(items)), "missing buildId for executed QA")
    reported = summary.get("counts")
    require(isinstance(reported, dict) and all(type(n) is int for n in reported.values())
            and reported == dict(counts), "summary counts differ from the ledger")
    return dict(counts), outstanding


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("matrix", type=Path)
    parser.add_argument("run", type=Path)
    parser.add_argument("--scope", default="all",
                        help="all, P0, P1 (includes P0), or comma-separated matrix IDs")
    parser.add_argument("--require-pass", choices=("P0", "all"), default="all",
                        help="P0 also requires all selected blocker items to pass")
    parser.add_argument("--expect-source", help="expected full Git commit of the source tested")
    args = parser.parse_args()
    try:
        counts, outstanding = verify_run(args.matrix, args.run, args.scope, args.require_pass, args.expect_source)
    except (OSError, ValueError, yaml.YAMLError) as exc:
        sys.exit(f"Invalid QA evidence: {exc}")
    print(json.dumps({"counts": counts, "outstanding": outstanding}, ensure_ascii=False))
    sys.exit(1 if outstanding else 0)
