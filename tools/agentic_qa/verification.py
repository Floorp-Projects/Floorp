# SPDX-License-Identifier: MPL-2.0
"""Trusted verification policy, derived from the sealed matrix, never model choices."""
import hashlib

from cases import require
from contract import batch, canonical, digest, execution_targets, read_json
import design_schema


def matrix(items, *, supplemental=False):
    return {item["key"]: design_schema.verification(item, supplemental=supplemental) for item in items}


def validate_plan(plan):
    items = list(plan["cases"])
    if "exploration" in plan:
        items.append(plan["exploration"])
    expected = dict(cases=matrix(items), probe=design_schema.verification(plan["probe"]))
    require(canonical(plan["verification"]) == canonical(expected), "Changed verification contract")
    if "supplement" in plan:
        extra = plan["supplement"]
        require(canonical(extra["verification"]) == canonical(matrix(extra["actions"], supplemental=True)),
                "Changed supplemental verification contract")
    if "feedback" in plan:
        feedback = plan["feedback"]
        require(canonical(feedback["verification"]) == canonical(design_schema.verification(feedback["action"])),
                "Changed exploration contract")


def manifest(plan, target, root, turns):
    """Bind every image to a label, only requesting judgments for audited checkpoints."""
    items = {c["key"]: c for c in batch(plan, target)}
    stages = {}
    for row in read_json(root / "results.json"):
        if row["status"] == "pass":
            for stage, filename in row["observed"].get("captures", {}).items():
                stages[row["key"] + "/" + filename] = stage
    methods = {k: design_schema.qualitative(c) for k, c in items.items()}
    missing = {(k, name) for k, choices in methods.items() for name in choices if name != "*"}
    result = {}
    for group in turns:
        for label, pixels in group:
            key, _, name = label.partition("/")
            require(key in items and label not in result, "Unknown or duplicate capture")
            stage = stages.get(label, name.removesuffix(".png").split("-", 1)[-1])
            choices = methods[key]
            task = choices.get(stage, choices.get("*"))
            missing.discard((key, stage))
            result[label] = dict(label=label, sha256=hashlib.sha256(pixels).hexdigest(), task=task)
    require(not missing, "Missing qualitative checkpoint")
    return result


def verify_reviews(plan, root, target, records):
    """Reconstruct the required subset and bind every result again at publication."""
    import visual
    import vision_report
    turns = visual.image_turns(visual.frames(plan, root, target))
    index = manifest(plan, target, root, turns)
    require(type(records) is list and len(records) == len(index), "Incomplete capture ledger")
    frames = []
    for record, (label, entry) in zip(records, index.items()):
        if entry["task"]:
            require(record.get("consistent") is True and record["label"] == label
                    and record["model"] == vision_report.MODEL and isinstance(record["seen"], str)
                    and 8 <= len(record["seen"].strip()) <= 400, "Unresolved qualitative checkpoint")
            frames.append(record["pixels"])
        else:
            require(record == entry, "Changed machine evidence")
            frames.append(entry)
    vision_report.validate(dict(model=vision_report.MODEL, plan=digest(plan), target=target,
                                frames=frames), plan, target, root, turns)
    return sum(bool(r["task"]) for r in index.values())


def verify_observation(plan, roots, observation):
    validate_plan(plan)
    sessions = plan["feedback"]["sessions"] + [observation["session"]]
    require(observation["findings"] == [] and set(observation["visual"]) == set(execution_targets(plan)),
            "Missing or rejected review")
    for target, result in observation["visual"].items():
        count = verify_reviews(plan, roots / target, target, result["images"])
        if count:
            sessions.append(result["session"])
        else:
            require(result["session"] is None, "Unexpected reviewer")
    require(all(isinstance(s, str) and s.strip() for s in sessions) and len(set(sessions)) == len(sessions), "Independent review required")
