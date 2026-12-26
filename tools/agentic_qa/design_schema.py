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


# Shared by the isolated signer and controller. Never load candidate test IDs.
INFRASTRUCTURE = ("citations", "execution", "final", "format", "matrix", "measurement",
                  "offline_publish", "offline_queue", "offline_receipt",
                  "offline_scope", "order", "product", "provenance", "receipt", "recovery",
                  "selection", "signed_scope", "stale")


def infrastructure(changes):
    from daylight_scope import fixture_protocol
    if fixture_protocol(changes):
        return {"infrastructure": list(INFRASTRUCTURE)}
    paths = [p for row in changes for p in (row["filename"], row.get("previous_filename")) if p]
    if any(p.startswith(("tools/agentic_qa/", "tools/firefox-product-tests/")) or p in (
            "tools/src/colocated_test_runner.ts", "tools/src/colocated_test_runner.test.ts",
            ".github/workflows/pr_qa_candidate.yml",
            ".github/workflows/qa_infrastructure.yml", ".github/workflows/colocated_runner_test.yml")
           or p.startswith(".github/workflows/agentic_qa") for p in paths):
        return {"infrastructure": list(INFRASTRUCTURE)}
    return {}


# Fixed plans are only available for small, complete changes in known UI
# components. Both the signing worker and the protected controller apply this.
AREAS = ("common", "panel-sidebar", "workspaces", "pwa")
_DAYLIGHT_FIXED_REASON = (
    "Exact pinned Daylight automation or Beta-lock maintenance cannot use generated browser missions. "
    "Run every common packaged-browser case, including common.smoke and common.two-window-restart, "
    "on every PR target. The native device lab and release/signing proof are unavailable at PR time "
    "and are excluded, not claimed; deterministic PR and queue workflow evidence remains mandatory."
)


def fixed_eligible(changes):
    from daylight_scope import isolated_from_daylight
    return (0 < len(changes) <= 8 and all(
        row.get("status") == "modified"
        and re.fullmatch(r"browser-features/chrome/common/(?:panel-sidebar|vertical-tabs|"
                         r"tabbar|split-view|mouse-gesture|context-menu|statusbar|tab-stacks|workspaces|tab-inline-edit|"
                         r"tab-strip-wheel-guard|window-drag|browser-tab-color|flex-order|reverse-sidebar-position|"
                         r"zen-mode|firefox-sidebar)/"
                         r"(?:[\w-]+/)*[\w.-]+\.(?:css|scss|tsx|ts)", row.get("filename", ""))
        and not row["filename"].endswith("/index.ts")
        and ("/workspaces/" not in row["filename"] or row["filename"].endswith((".css", ".scss")))
        and len(row.get("patch") or "") <= 10000
        and not re.search(r"(?im)^[+-].*(?:session|persist|storage|profile|permission|security|cookie|"
                          r"password|startup|shutdown|privatebrowsing|writefile|deletefile|restore\w*\s*\()",
                          row.get("patch") or "") for row in changes)
        and isolated_from_daylight(changes))


def fixed_cases(items, selection):
    areas = set(selection["areas"])
    selected = [c for c in items if c["key"].split(".")[0] in areas]
    require(not any(c["automation"] == "device" for c in items), "device-required")
    require({c["key"].split(".")[0] for c in selected} == areas
            and all(set(selection["targets"]) <= set(c["targets"]) for c in selected),
            "fixed-coverage")
    return selected


def fixed_probe(items, selection):
    smoke = next(c for c in items if c["key"] == "common.smoke")
    return dict(smoke, targets=selection["targets"][:1])


def offline_plan(changes):
    from daylight_scope import automation_protocol, offline_only
    protocol = automation_protocol(changes)
    if protocol:
        fixed = dict(decision="WARN", areas=["common"], targets=sorted(TARGETS), reason=_DAYLIGHT_FIXED_REASON)
        return dict(cases=[], fixed=fixed, infrastructure=list(INFRASTRUCTURE), protocol=protocol)
    if offline_only(changes):
        return dict(scope="offline-qa", infrastructure=list(INFRASTRUCTURE))


def validate_design(data, changes):
    if type(data) is dict and "scope" in data:
        require(data == offline_plan(changes), "offline-scope")
        return
    if isinstance(data, dict) and "fixed" in data:
        if "infrastructure" in data or "protocol" in data:
            require(data == offline_plan(changes) and data.get("protocol") in ("migration", "beta-update"),
                    "fixed-scope")
            return
        require(set(data) == {"fixed", "cases"} and data["cases"] == [] and fixed_eligible(changes),
                "fixed-scope")
        choice = data["fixed"]
        require(type(choice) is dict and set(choice) == {"decision", "areas", "targets", "reason"})
        require(choice["decision"] in ("PASS", "WARN") and type(choice["reason"]) is str
                and 8 <= len(choice["reason"].strip()) <= len(choice["reason"]) <= 800)
        for key, allowed in (("targets", TARGETS), ("areas", AREAS)):
            values = choice[key]
            require(type(values) is list and values and all(type(v) is str and v in allowed for v in values)
                    and len(values) == len(set(values)), "fixed-" + key)
        require("common" in choice["areas"] and
                (not any("/panel-sidebar/" in c["filename"] or "/vertical-tabs/" in c["filename"]
                         for c in changes) or "panel-sidebar" in choice["areas"]), "fixed-minimum")
        return
    extra = infrastructure(changes)
    require(type(data) is dict and set(data) == {"impact", "cases", "rounds", "findings"} | set(extra))
    require(all(data[k] == v for k, v in extra.items()), "infrastructure")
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


# Derived by the trusted controller and Mira from the same closed action vocabulary.
# These objectives are additional to every machine assertion and capture binding.
_RAIL = "Check for clipped, overlapping or stale Floorp panel rail controls."
_STRIP = "Check the tab strip for obscured labels, clipping or overlap with the panel rail."
_BOOKMARKS = "Check Bookmarks sidebar presentation for stale content or overlap."
_HISTORY = "Check restored tab labels are legible and agree with the selected content."
_WINDOW_CONTROLS = "Check the menu bar and window controls for duplication, clipping or overlap."
_PANEL_CHROME = "Check panel header labels, the selected custom icon, mode separation and chrome surfaces."
_ROUNDED_PAGE = "Check the rounded normal-page card, frame, clipping, shadow suppression and split-view boundary."
_ONELINER = "Check one-liner toolbar overlap, overflow behavior and urlbar usability."
_CLOSE_HOVER = "Check narrow-tab close-button reveal, clipping, collapse, exclusions and stable tab geometry."
_SCROLLBAR_NODRAG = "Check scrollbar window-drag exclusion sheet registration."
_CONTENT_SURFACE = "Check the dark content backdrop, clipped corners and pendingpaint indicator."
_FIXED = {
    "common.two-window-restart": {},
    "workspaces.archive-history": {},
    "workspaces.container-history": {},
    "workspaces.reopen-recent-backup": {},
    "workspaces.reopen-layout": {
        "collapsed": "Check the collapsed group leaves the split tabs readable.",
        "panes": "Check both restored split pages are readable and unobscured.",
    },
    "workspaces.restored-sidebar-workspaces": {"contact": _STRIP},
    "workspaces.upgrade-workspace-backup": dict.fromkeys(("reopened", "back", "forward"), _HISTORY),
    "pwa.confirm-removal": {
        "dialog": "Check removal dialog text and actions are legible and unobscured.",
        "menu": "Check the remaining app is legible and visually distinct in the menu.",
    },
    "pwa.reset-deleted-container": {
        "deleted_warning": "Check the inline warning and Reset control visually belong to the affected row.",
    },
    "pwa.readonly-address": {},
}
_VISUAL_OPS = {
    "inspect_sidebar": _RAIL + " " + _BOOKMARKS,
    "panel_on": _RAIL, "panel_off": _RAIL,
    "sidebar_open": _BOOKMARKS, "sidebar_close": _BOOKMARKS,
    "vertical_on": _STRIP, "vertical_off": _STRIP, "inspect_tab_style": _STRIP,
    "tabbar_multirow": _STRIP, "inspect_window_controls": _WINDOW_CONTROLS,
    "panel_web_fixture": _PANEL_CHROME, "inspect_panel_chrome": _PANEL_CHROME,
    "panel_overlay_on": _PANEL_CHROME, "panel_overlay_off": _PANEL_CHROME,
    "panel_float_on": _PANEL_CHROME, "panel_float_off": _PANEL_CHROME,
    "oneliner_on": _ONELINER, "oneliner_off": _ONELINER, "inspect_oneliner_layout": _ONELINER,
    "close_hover_on": _CLOSE_HOVER, "close_hover_off": _CLOSE_HOVER,
    "close_hover_probe": _CLOSE_HOVER, "close_hover_clear": _CLOSE_HOVER,
    "inspect_close_hover": _CLOSE_HOVER, "inspect_scrollbar_nodrag": _SCROLLBAR_NODRAG,
    "split_view_fixture": _ROUNDED_PAGE,
    "rounded_page_on": _ROUNDED_PAGE, "rounded_page_off": _ROUNDED_PAGE,
    "inspect_rounded_page": _ROUNDED_PAGE,
    "lepton_fully_dark": _CONTENT_SURFACE, "content_pendingpaint": _CONTENT_SURFACE,
    "inspect_content_surface": _CONTENT_SURFACE,
}


def qualitative(item):
    """Mandatory visual judgments by capture stage. No model-supplied routing."""
    fallback = {"*": "Check visual agreement with the operation and flag unclear or obscured UI."}
    mode, steps = item.get("automation"), item.get("steps")
    if not steps:
        return fallback
    if mode == "generated":
        return {f"s{i}": _VISUAL_OPS[s["op"]] for i, s in enumerate(steps) if s["op"] in _VISUAL_OPS}
    if mode == "device":
        return dict.fromkeys(("contact", "baseline", "results"), "Check native UI for unexpected prompts or errors.")
    if mode == "browser":
        return _FIXED.get(item["key"], fallback).copy()
    if mode == "auto":
        views = {}
        if "pwa-cancel" in steps:
            views["prompt"] = "Check cancellation controls and the named app are legible and unobscured."
        if "sidebar" in steps:
            views[str(steps.index("restart") if "restart" in steps else len(steps))] = _STRIP
        if "restored-sidebar" in steps:
            views[str(len(steps))] = _STRIP
        return views
    return fallback


def verification(item):
    """Resolve timing, evidence and oracles without extending the signed proposal schema."""
    mode, steps = item["automation"], item["steps"]
    assertions = []

    def check(at, op, expect, method, evidence):
        assertions.append(dict(at=at, op=op, expect=expect, method=method, evidence=evidence))

    if mode == "generated":
        validate_steps(steps)
        for i, step in enumerate(steps):
            op = step["op"]
            method = {
                "inspect_accessibility": "Gecko accessibility tree roles, names and states",
                "inspect_sidebar": "DOM geometry, controller state and persisted preference",
                "inspect_tab_style": "Stored design and native sidebar state",
                "inspect_workspace": "Window startup state, DOM and workspace membership",
                "inspect_window_controls": "Chrome DOM state and computed menu-bar layout",
                "inspect_panel_chrome": "Fixed panel DOM, accessibility names, icon URL, mode and computed surfaces",
                "inspect_oneliner_layout": "Fixed nav/tab/urlbar geometry and computed visibility",
                "inspect_close_hover": "Fixed hover lock, computed close-button visibility and tab geometry",
                "inspect_scrollbar_nodrag": "Registered fixed agent sheet and its bare no-drag rule",
                "inspect_rounded_page": "Persisted design config and fixed rounded-page computed geometry",
                "inspect_content_surface": "Persisted design prefs and fixed content-surface computed style",
                "restart": "Clean exit, new launch and restored browser state",
                "pwa_copy_selection": "Exact selected text and trusted paste",
                "pwa_copy_address": "Exact full address and trusted paste",
            }.get(op, "Exact browser state via Marionette")
            check(f"s{i}", op, step["expect"], method, f"trace[{i}].actual, s{i} PNG, launch log")
    elif mode == "auto":
        from cases import OPERATIONS
        for i, op in enumerate(steps):
            check(f"step {i}", op, {k: item["expect"][k] for k in OPERATIONS[op]},
                  "Exact operation event values", "Bound action and shutdown log")
        if "prefs" in steps:
            check("after relaunch and clean exit", "session", {"consumed_sha256": "equals session_sha256"},
                  "Compare SHA-256", "sessionstore.jsonlz4 and sessionstore-backups/previous.jsonlz4")
        if "recent-backup" in steps:
            from backup import CLICK_WINDOW_MS, EXPECTED_HISTORY
            check("manual save and shutdown", "backup", dict(history=EXPECTED_HISTORY,
                  max_click_ms=CLICK_WINDOW_MS, persisted_backup_sha256="equals backup_sha256"),
                  "Compare timing, entries and digests", "Backup events and manual file hash")
    else:
        from contract import CHECKPOINTS, CLICK_WINDOW_MS, REOPEN_STAGES, daylight_checks
        key = item["key"]
        if mode == "device":
            for target in sorted(item["targets"]):
                check(target + " signed device stages", key, daylight_checks(key, target),
                      "Verify device signature and per-platform checks", "Bound native logs, captures and receipt")
        else:
            require(mode == "browser" and (key in CHECKPOINTS or key == "workspaces.reopen-recent-backup"))
            check("ordered scenario checkpoints", key, CHECKPOINTS.get(key, REOPEN_STAGES),
                  "Exact stage values and bound captures", "Stage record, named PNGs and launch log")
            if key in {"workspaces.reopen-recent-backup", "workspaces.upgrade-workspace-backup"}:
                check("save and reopen", "history", dict(max_click_ms=CLICK_WINDOW_MS,
                      reopened_sha256="equals saved_sha256"), "Compare timing and digests", "Bound history record")
    return dict(assertions=assertions, visual=qualitative(item))
