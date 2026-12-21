# SPDX-License-Identifier: MPL-2.0
"""One supplemental round. The original measurements and signed decisions are immutable."""
from cases import require
from contract import canonical, digest, positive
import design_schema
import verification

LIMIT = 160 * 1024
FINAL = """
Return {"findings":[short blocking findings],"gaps":[]}. Findings include any defect,
uncertainty, missing evidence, failed or unexecuted test. Never classify these as gaps.
Only on PRs, if every existing requirement passed and only NEW measurable scenarios
are needed to assess changed behavior, use empty findings and 1-3 gaps. Each gap has
{"id":"g1","path":"exact changed path","reason":"missing scenario and expected outcome",
 "targets":["linux-x64"],"observed":[{"target":"linux-x64","key":"exact measured case key"}]}.
Number gaps sequentially. Include every affected target. Cite existing observations which
motivate the new experiment. Include unrelated concerns in neither list. Unmeasurable
material risks remain blocking findings. No extra fields. Empty lists mean adequate coverage.
"""
DESIGN = """
Use the supplied change and measurements. Return {"cases":[...]} with exactly one
new independent experiment per gap in gap order. Each case has id (lowercase kebab
case up to 40 chars), rationale (under 500 chars), path, line (an exact changed
line including + or -), targets (same order as gap) and steps. Each step has op
and expect with all typed predictions. 2-12 steps, <=2 restarts. Begin each case
in a fresh profile. No arbitrary code. Never repeat an already covered sequence.
For rapid repeated external preference writes, panel_burst requires vertical_on
and panel_on first. It synchronously writes false,false,true,true and must measure
four external writes and two change notifications. It cannot count internal setter calls.
Do not claim coverage of unobservable behavior. If impossible return {"cases":[]}.
"""
RESOLVE = """
Review original evidence and the new measurements together against the original change.
Do not change any expectation or request another round. Any defect, missing gap,
insufficient evidence or uncertainty is blocking. Return {"findings":[short blocking
findings],"resolved":[{"id":"g1","case":"generated.case-id","target":"linux-x64",
"step":0}]}. Cite a zero-based measured step for each resolved gap and target
exactly once. Only cite a step that directly demonstrates the required outcome
in the relevant window. Only its measured fields are evidence. No additional fields.
"""


def validate_gaps(plan, summary, gaps):
    require(plan["mode"] == "pr" and "supplement" not in plan and type(gaps) is list
            and 1 <= len(gaps) <= 3 and summary["results"] and summary["investigate"] == []
            and all(row["status"] == "pass" for row in summary["results"]), "Not a coverage-only gap")
    observed = {(r["target"], r["key"]) for r in summary["results"]}
    check_references(plan, gaps, observed)


def check_references(plan, gaps, observed):
    require(type(gaps) is list and 1 <= len(gaps) <= 3, "Invalid gap count")
    for index, gap in enumerate(gaps, 1):
        require(type(gap) is dict and set(gap) == {"id", "path", "reason", "targets", "observed"}
                and gap["id"] == f"g{index}" and type(gap["reason"]) is str
                and 8 <= len(gap["reason"].strip()) <= len(gap["reason"]) <= 700
                and gap["path"] in {d["path"] for d in plan["change"]["diff"]}, "Invalid gap")
        targets, refs = gap["targets"], gap["observed"]
        require(type(targets) is list and targets and len(set(targets)) == len(targets)
                and set(targets) <= set(plan["candidates"]) and type(refs) is list and 1 <= len(refs) <= 6
                and all(type(r) is dict and set(r) == {"target", "key"}
                        and (r["target"], r["key"]) in observed for r in refs), "Unbound gap")


def validate_cases(plan, gaps, cases):
    changes = [dict(filename=c["path"], patch=c["patch"]) for c in plan["change"]["diff"]]
    design_schema.validate(cases, changes, supplemental=True)
    require(len(cases) == len(gaps), "Uncovered gap")
    used = set(plan["order"])
    prior = [*plan["cases"], plan["feedback"]["action"]]
    for g, case in zip(gaps, cases):
        require(case["path"] == g["path"] and case["targets"] == g["targets"]
                and "generated." + case["id"] not in used, "Wrong gap coverage")
        for target in case["targets"]:
            require(not any(target in i["targets"] and i["steps"] == case["steps"]
                            for i in prior), "Repeated coverage")
        prior.append(case)


def request_for(plan, summary, observation, cases, evidence):
    gaps = observation["gaps"]
    validate_gaps(plan, summary, gaps)
    validate_cases(plan, gaps, cases)
    require(observation["findings"] == [] and "closure" not in observation, "Blocking finding")
    data = {k: plan[k] for k in ("pr", "base", "head", "run", "attempt", "source_run", "review_id")}
    data.update(plan_sha=digest(plan), summary_sha=digest(summary), observation_sha=digest(observation),
                gaps=gaps, cases=cases, evidence=evidence)
    require(len(canonical(data)) <= LIMIT, "Supplement exceeds audit budget")
    return data


def compile_plan(parent, request, signature):
    actions = [design_schema.compile_case(c) for c in request["cases"]]
    return dict(parent, supplement=dict(parent=digest(parent), request=request, signature=signature,
                                       actions=actions, verification=verification.matrix(actions, supplemental=True)))


def validate_supplement(plan):
    extra = plan["supplement"]
    request = extra["request"]
    require(set(extra) == {"parent", "request", "signature", "actions", "verification"}
            and len(canonical(request)) <= LIMIT and extra["parent"] == request["plan_sha"]
            and all(plan[k] == request[k] for k in
                    ("pr", "base", "head", "run", "attempt", "source_run", "review_id"))
            and positive(extra["signature"]["id"]) and extra["signature"]["body"], "Wrong supplement")
    parent = dict(plan)
    del parent["supplement"]
    from contract import batch
    inventory = {(t, item["key"]) for t in parent["candidates"] for item in batch(parent, t)}
    check_references(parent, request["gaps"], inventory)
    validate_cases(parent, request["gaps"], request["cases"])
    require(canonical(extra["actions"]) == canonical(
        [design_schema.compile_case(c) for c in request["cases"]]), "Changed supplemental actions")


def bind_resolution(request, citations, results):
    """The reviewer selects a step. Only the verified trace can supply its facts."""
    expected = {(g["id"], "generated." + c["id"], t): c["steps"]
                for g, c in zip(request["gaps"], request["cases"]) for t in g["targets"]}
    require(type(citations) is list and len(citations) == len(expected)
            and results["investigate"] == [] and len(results["results"]) == len(expected),
            "Incomplete reassessment")
    traces = {}
    for result in results["results"]:
        key = (result["key"], result["target"])
        require(result["status"] == "pass" and key not in traces, "Unverified supplemental result")
        traces[key] = result["observed"].get("trace")
    bound = []
    for row in citations:
        require(type(row) is dict and set(row) == {"id", "target", "case", "step"}
                and all(type(row[k]) is str for k in ("id", "target", "case"))
                and type(row["step"]) is int, "Invalid step citation")
        steps = expected.pop((row["id"], row["case"], row["target"]), [])
        index = row["step"]
        require(0 <= index < len(steps), "Unverified gap resolution")
        trace = traces.get((row["case"], row["target"]))
        require(canonical(trace) == canonical([dict(op=s["op"], actual=s["expect"]) for s in steps]),
                "Supplemental measurements disagree with approved steps")
        bound.append(dict(row, op=trace[index]["op"], actual=trace[index]["actual"]))
    require(not expected, "Unresolved gap")
    return bound


def check_resolution(request, resolved, results):
    require(type(resolved) is list and all(type(row) is dict for row in resolved), "Invalid resolutions")
    citations = [{k: v for k, v in row.items() if k not in {"op", "actual"}} for row in resolved]
    require(canonical(resolved) == canonical(bind_resolution(request, citations, results)),
            "Resolution does not match measured step")
