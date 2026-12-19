# SPDX-License-Identifier: MPL-2.0
"""Closed data interface shared by the signing worker and protected controller."""
import json
import re

from dynamic_schema import SCHEMA, check_address_sequence

AXES = ("normal", "boundary", "regression", "interaction", "persistence", "platform", "user_flow", "risks")
TARGETS = {"linux-x64", "macos-arm64", "windows-x64"}


def require(ok, reason='shape'):
    if not ok:
        raise ValueError("design-invalid-" + reason)


def validate_steps(steps):
    require(type(steps) is list and 2 <= len(steps) <= 12)
    restarts = 0
    for step in steps:
        require(type(step) is dict and set(step) == {"op", "expect"})
        op, expected = step["op"], step["expect"]
        require(type(op) is str and op in SCHEMA and type(expected) is dict
                and expected and set(expected) == set(SCHEMA[op]), "observations")
        for name, value in expected.items():
            require(any(type(value) is type(choice) and value == choice for choice in SCHEMA[op][name]), "value")
        restarts += op == "restart"
    require(restarts <= 2 and restarts < len(steps))
    check_address_sequence([step["op"] for step in steps])


def validate(cases, changes):
    require(type(cases) is list and 1 <= len(cases) <= 3)
    patches = {row["filename"]: row.get("patch", "").split("\n") for row in changes}
    seen = set()
    for case in cases:
        require(type(case) is dict and set(case) == {"id", "rationale", "path", "line", "targets", "steps"})
        key, targets = case["id"], case["targets"]
        require(type(key) is str and re.fullmatch("[a-z][a-z0-9-]{0,39}", key) and key not in seen)
        seen.add(key)
        require(type(targets) is list and targets and all(type(t) is str for t in targets)
                and len(set(targets)) == len(targets) and set(targets) <= TARGETS)
        line, path = case["line"], case["path"]
        require(type(path) is str and type(line) is str and line.startswith(("+", "-"))
                and line[1:].strip() and len(line) <= 512 and line in patches.get(path, []), "diff-anchor")
        reason = case["rationale"]
        require(type(reason) is str and reason.strip() and len(reason) <= 500)
        validate_steps(case["steps"])


def validate_design(data, changes):
    require(type(data) is dict and set(data) == {"impact", "cases", "rounds", "findings"})
    require(len(json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()) <= 16384)
    require(type(data["impact"]) is dict and set(data["impact"]) == set(AXES)
            and all(type(v) is str and v.strip() for v in data["impact"].values()))
    require(type(data["rounds"]) is int and data["rounds"] in (1, 2)
            and type(data["findings"]) is list and bool(data["findings"]) == (data["rounds"] == 2)
            and all(type(v) is str and v.strip() for v in data["findings"]))
    validate(data["cases"], changes)


def compile_case(case):
    return dict(key="generated." + case["id"], required=True, modes=["pr"], targets=case["targets"],
                automation="generated", fixture="fresh", steps=case["steps"],
                expect={"trace": [{"op": step["op"], "actual": step["expect"]} for step in case["steps"]]},
                spec=case["path"], purpose=case["rationale"], origin=case["line"])
