# SPDX-License-Identifier: MPL-2.0
"""Offline PR diagnostics only. The caller verifies run provenance and Mira signature.

Use a trusted checkout with the matching fixed matrices and a fresh, private
scratch directory. Never executes a candidate, requests credentials or posts status.
"""
import hashlib
import io
from pathlib import Path
import re
from zipfile import ZipFile

import cases
from cases import require
import contract
from contract import canonical, digest, read_json
import controller
import daylight_scope
import design_schema
import transport
import vision_report
import visual
import verification


def _stage(metadata, folder, root):
    root.mkdir(mode=0o700)
    plans = [m for m in metadata if m["name"].startswith("qa-plan-")]
    plan, = plans
    match = re.fullmatch(r"qa-plan-([1-9][0-9]*)-([1-9][0-9]*)", plan["name"])
    require(match is not None, "Invalid archive set")
    run, attempt = map(int, match.groups())
    suffix = f"-{run}-{attempt}"
    paths = {"qa-" + name + suffix: root / name for name in ("plan", "adapt", "verdict")}
    for t in cases.PR:
        for name in ("probe", "results"):
            paths[f"qa-{name}{suffix}-{t}"] = root / name / t
        paths[f"qa-pixels{suffix}-{t}"] = root / "vision" / t
    selected = {}
    ids = set()
    for item in metadata:
        name, index = item["name"], item["id"]
        if name not in paths:
            continue
        require(contract.positive(index) and index not in ids and name not in selected, "Duplicate artifact")
        require(not item.get("expired"), "Expired artifact")
        ids.add(index)
        path = folder / f"{index}.zip"
        require(path.is_file() and not path.is_symlink()
                and 0 < path.stat().st_size <= transport.RESULT_LIMIT, "Missing archive")
        data = path.read_bytes()
        require(item["digest"] == "sha256:" + hashlib.sha256(data).hexdigest()
                and item.get("size_in_bytes", len(data)) == len(data), "Changed archive")
        dest = paths[name]
        # Windows device names must never reach open(), even with a file extension.
        stream = io.BytesIO(data)
        with ZipFile(stream) as archive:
            require(not any(re.fullmatch(r"(?:con|aux|prn|nul|com[0-9]|lpt[0-9])",
                                         n.split(".")[0], re.I) for n in archive.namelist()), "Reserved file")
        dest.mkdir(parents=True)
        if name.startswith("qa-pixels-"):
            filename = dest.name + ".json"
            transport.unpack(stream, dest, transport.RESULT_LIMIT, filename)
            (dest / filename).rename(dest.parent / filename)
            dest.rmdir()
        else:
            transport.unpack(stream, dest, transport.RESULT_LIMIT)
        selected[name] = item
    return run, attempt, selected


def _device_scope(changes, omitted):
    if not omitted:
        return
    # Offline replay can check reachability, not authenticate Mira's verdict.
    selections = {frozenset()}
    for required in daylight_scope.IMPACT.values():
        selections |= {prior | required for prior in selections}
    require(set(contract.DAYLIGHT) == daylight_scope.ALL
            and daylight_scope.isolated_from_daylight(changes)
            and any(omitted == sorted(daylight_scope.ALL - keep) for keep in selections),
            "Invalid Daylight scope")


def _plan(initial, run, attempt):
    contract.check_plan(initial, digest(initial), run, attempt)
    require(initial["mode"] == "pr" and "feedback" not in initial
            and re.fullmatch("[0-9a-f]{40}", initial["base"]), "Expected PR")
    changes = []
    for row in initial["change"]["diff"]:
        lines = row["patch"].splitlines()
        require(row["incomplete"] is False, "Incomplete diff")
        changes.append(dict(row, filename=row["path"], additions=sum(s.startswith("+") for s in lines),
                            deletions=sum(s.startswith("-") for s in lines)))
    audit = initial["audit"]
    design_schema.validate_design(audit["design"], changes)
    omitted = audit.get("daylight_excluded", [])
    _device_scope(changes, omitted)
    fixed = [c for c in cases.local() if "pr" in c["modes"] and c["key"] not in omitted]
    generated = [design_schema.compile_case(c) for c in audit["design"]["cases"]]
    selection = audit["design"].get("fixed")
    if selection:
        fixed = design_schema.fixed_cases(fixed, selection)
        probe = design_schema.fixed_probe(fixed, selection)
    else:
        probe = dict(generated[0], targets=generated[0]["targets"][:1])
    require(canonical(fixed + generated) == canonical(initial["cases"])
            and canonical(initial["probe"]) == canonical(probe),
            "Changed matrix or probe")
    if "exploration" in initial:
        item = initial["exploration"]
        ops = item["steps"]
        changed = {c["filename"] for c in changes}
        impacted = [c for c in fixed if c["automation"] == "auto" and (
            c["spec"] in changed or c["source"] in changed or any(
                Path(c["source"]).parent.parent in Path(path).parents
                and Path(c["source"]).parent.parent != Path(".") for path in changed))]
        eligible = [t for t in initial["candidates"] if set(ops) <= {
            step for c in impacted if t in c["targets"] for step in c["steps"]}]
        require(2 <= len(ops) <= 4 and len(set(ops)) == len(ops) and ops[0] == "startup"
                and set(ops) <= {"startup", "navigate", "tabs", "windows", "sidebar"}
                and eligible and set(item["targets"]) == set(eligible) and len(item["targets"]) == len(eligible)
                and canonical(item) == canonical(dict(key="explore.interaction", required=False, automation="auto",
                    fixture="fresh", steps=ops, targets=item["targets"],
                    expect={k: True for s in ops for k in cases.OPERATIONS[s]})), "Invalid exploration")


def _summary(plan, root, selected):
    probe = "feedback" not in plan
    kind = "probe" if probe else "results"
    targets = plan["probe"]["targets"] if probe else plan["candidates"]
    prefix = f"qa-{kind}-{plan['run']}-{plan['attempt']}-"
    receipts = transport.receipts({t: selected[prefix + t] for t in targets})
    roots = {t: root / kind / t for t in targets}
    return dict(receipts=receipts, **contract.inspect_results(plan, roots))


def _feedback(initial, plan, summary, root):
    fb = plan["feedback"]
    require(canonical(plan) == canonical(dict(initial, feedback=fb)) and fb["initial"] == digest(initial)
            and fb["receipts"] == summary["receipts"]
            and canonical(fb["observations"]) == canonical(controller.measurements(summary)), "Probe changed")
    target, = initial["probe"]["targets"]
    folder = root / "probe" / target
    images = fb["images"]
    verification.validate_plan(plan)
    visual_count = verification.verify_reviews(initial, folder, target, images)
    if "fixed" in initial["audit"]["design"]:
        sessions = fb["sessions"]
        require(len(sessions) == len(set(sessions)) == 1 + int(visual_count > 0)
                and all(sessions) and sessions[-1] == initial["executor"], "Reused session")
        return
    require(fb["trigger"] in [i["label"] for i in images], "Missing probe capture")
    sessions = fb["sessions"]
    offset = int(visual_count > 0)
    require(len(fb["revisions"]) <= 1 and len(sessions) == len(set(sessions)) == 3 + offset + 2 * len(fb["revisions"])
            and all(sessions) and sessions[offset] == initial["executor"], "Reused session")
    action = fb["action"]
    design_schema.validate_steps(action["steps"])
    prior = [c["steps"] for c in initial["cases"] if c["automation"] == "generated" and target in c["targets"]]
    for revision in fb["revisions"]:
        proposal, findings = revision["proposal"], revision["findings"]
        require(proposal["trigger"] in [i["label"] for i in images]
                and 8 <= len(proposal["reason"].strip()) <= len(proposal["reason"]) <= 500
                and 1 <= len(findings) <= 6 and all(isinstance(f, str) and 8 <= len(f.strip()) <= len(f) <= 500
                                                    for f in findings), "Invalid follow-up revision")
        design_schema.validate_steps(proposal["steps"])
    controller.check_follow_up(action["steps"], prior, fb["revisions"])
    require(8 <= len(action["purpose"].strip()) <= len(action["purpose"]) <= 500,
            "Missing follow-up rationale")
    expected = design_schema.compile_case(dict(id="follow-up", targets=[target], steps=action["steps"],
                                         path="observations", line=digest(summary), rationale=action["purpose"]))
    expected["key"] = "explore.follow-up"
    require(canonical(action) == canonical(expected), "Changed follow-up")


def _inspect_target(plan, target, folder, stage):
    items = {c["key"]: c for c in contract.batch(plan, target)}
    rows = read_json(folder / "results.json")
    used, builds = set(), {}
    stage.update(cases=len(rows), failures=[], blocked=[], verified=0)
    for row in rows:
        item = items.pop(row["key"])
        identity = contract.binding(plan, target, item)
        require(all(canonical(row[k]) == canonical(v) for k, v in identity.items()), "Wrong binding")
        if row["status"] in ("fail", "blocked"):
            stage["failures" if row["status"] == "fail" else "blocked"].append(item["key"])
            continue
        require(item["automation"] in ("generated", "browser", "auto")
                and row["status"] == "pass" and contract.positive(row["duration_ms"])
                and all(row[k] == row["candidate"][k] for k in ("build_id", "version"))
                and (item["automation"] in ("generated", "browser")
                     or canonical(row["observed"]) == canonical(item["expect"])), "Observation mismatch")
        contract.check_proof(row, item, folder, used, builds, identity)
        stage["verified"] += 1
    stage["missing"] = sorted(items)
    require(not items and stage["verified"] == len(rows), "Incomplete results")


def inspect_archive_set(metadata, folder, root):
    """Stage verified ZIPs in a nonexistent root. Success only covers offline evidence."""
    stages = {}
    report = dict(passed=False, stages=stages, scope="offline-only")

    def check(name, operation):
        stage = stages[name] = dict(passed=False)
        try:
            value = operation(stage)
        except Exception as error:
            # Never echo arbitrary product, model or archive data.
            stage["error"] = type(error).__name__
            return None
        stage["passed"] = True
        return value

    archives = check("archive", lambda _: _stage(metadata, folder, root))
    if not archives:
        return report
    run, attempt, selected = archives

    def load(stage):
        initial = read_json(root / "plan/plan.json")
        _plan(initial, run, attempt)
        report.update({k: initial[k] for k in ("run", "attempt", "head", "base", "pr", "review_id")})
        stage.update(cases=len(initial["cases"]), generated=len(initial["audit"]["design"]["cases"]))
        return initial

    initial = check("plan", load)
    if not initial:
        return report

    def probe(stage):
        summary = _summary(initial, root, selected)
        require(canonical(summary) == canonical(read_json(root / "adapt/verified.json")), "Probe changed")
        stage.update(cases=len(summary["results"]))
        return summary

    summary = check("probe", probe)

    def adapt(stage):
        plan = read_json(root / "adapt/plan.json")
        _feedback(initial, plan, summary, root)
        stage.update(images=len(plan["feedback"]["images"]), steps=len(plan["feedback"].get("action", {}).get("steps", [])))
        return plan

    plan = check("feedback", adapt)
    if not plan:
        return report
    devices = any(c["automation"] == "device" for c in plan["cases"])
    for target in sorted(plan["candidates"]):
        folder = root / "results" / target
        check("results." + target, lambda stage: _inspect_target(plan, target, folder, stage))

        def pixels(stage):
            if devices:
                stage["requires_device_evidence"] = True
            require(not devices, "Separate device evidence needed")
            data = read_json(root / "vision" / (target + ".json"))
            turns = visual.image_turns(visual.frames(plan, folder, target))
            stage.update(images=len(vision_report.validate(data, plan, target, folder, turns)))

        check("pixels." + target, pixels)

    def observations(stage):
        if devices:
            stage["requires_device_evidence"] = True
        require(not devices, "Separate device evidence needed")
        measured = _summary(plan, root, selected)
        require(canonical(plan) == canonical(read_json(root / "verdict/plan.json"))
                and canonical(measured) == canonical(read_json(root / "verdict/verified.json"))
                and not measured["investigate"], "Missing or inconsistent observations")
        observation = read_json(root / "verdict/observations.json", controller.REPORT_LIMIT)
        verification.verify_observation(plan, root / "results", observation)
        stage.update(cases=len(measured["results"]))

    check("observations", observations)
    report["passed"] = all(stage["passed"] for stage in stages.values())
    return report
