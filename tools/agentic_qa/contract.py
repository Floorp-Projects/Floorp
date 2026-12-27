# SPDX-License-Identifier: MPL-2.0
"""The CI controller owns the plan. Browser jobs can only supply observations."""
import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import struct
import zlib

from backup import CLICK_WINDOW_MS, EXPECTED_HISTORY
from cases import COMMON, OPERATIONS, PR, STABLE, require
from pwa import STORE_DIGEST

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


def unique(pairs):
    require(len(dict(pairs)) == len(pairs), "Repeated JSON field")
    return dict(pairs)


PLAN_LIMIT = 1024 * 1024


def write_plan(path: Path, plan):
    data = canonical(plan)
    require(len(data) <= PLAN_LIMIT, "Plan exceeds reader limit")
    path.write_bytes(data)


def read_json(path: Path, limit=PLAN_LIMIT):
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= limit,
            "Missing or oversized JSON file")
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def positive(value):
    return type(value) is int and value > 0


WAITING_PREFIXES = {"integration": "qa-waiting", "package": "qa-package-waiting"}
WAITING_CONTEXTS = {"Floorp / Agentic QA", "Floorp / Agentic QA (shadow)"}
WAITING_STATUS_PAGES = 10


def commit_status_history(github_api, head):
    """Read a bounded, internally consistent newest-first commit status history."""
    endpoint = f"commits/{head}/statuses?per_page=100"
    rows, seen, first = [], set(), None
    for page in range(1, WAITING_STATUS_PAGES + 1):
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


def waiting_marker_name(kind, run, attempt, pr, waiting):
    require(kind in WAITING_PREFIXES and all(positive(value) for value in (run, attempt, pr, waiting)),
            "Invalid waiting marker")
    return f"{WAITING_PREFIXES[kind]}-{run}-{attempt}-{pr}-{waiting}"


def parse_waiting_marker(name):
    if not isinstance(name, str):
        return None
    for kind, prefix in WAITING_PREFIXES.items():
        if not name.startswith(prefix + "-"):
            continue
        parts = name[len(prefix) + 1:].split("-")
        if len(parts) == 4 and all(re.fullmatch(r"[1-9][0-9]*", part) for part in parts):
            run, attempt, pr, waiting = map(int, parts)
            return dict(kind=kind, run=run, attempt=attempt, pr=pr, waiting=waiting)
    return None


def parse_legacy_waiting_marker(name):
    """Recognize the pre-attempt integration-only marker."""
    match = isinstance(name, str) and re.fullmatch(r"qa-waiting-([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)", name)
    if not match:
        return None
    run, pr, waiting = map(int, match.groups())
    return dict(kind="integration", run=run, pr=pr, waiting=waiting)


def waiting_record(kind, run, attempt, base, head, pr, waiting):
    require(kind in WAITING_PREFIXES and all(positive(value) for value in (run, attempt, pr, waiting))
            and re.fullmatch(r"[a-f0-9]{40}", base) and re.fullmatch(r"[a-f0-9]{40}", head),
            "Invalid waiting record")
    return dict(schema=1, mode="waiting", waiting_kind=kind, run=run, attempt=attempt,
                base=base, head=head, pr=pr, waiting=waiting)


def waiting_statuses(rows, target_url):
    """Return immutable waiting statuses for one backing QA run in creation order."""
    entries = []
    for row in rows:
        match = re.fullmatch(r"Waiting for (integration|package) ([1-9][0-9]*)", row.get("description") or "")
        if not match or row.get("target_url") != target_url:
            continue
        creator = row.get("creator") or {}
        require(positive(row.get("id")) and row.get("state") == "pending"
                and row.get("context") in WAITING_CONTEXTS
                and creator.get("id") == 41898282 and creator.get("login") == "github-actions[bot]",
                "Unexpected waiting status issuer")
        entries.append((row["id"], match[1], int(match[2])))
    require(len({row[0] for row in entries}) == len(entries), "Repeated waiting status ID")
    return sorted(entries)


def waiting_transition_allowed(rows, target_url, kind, attempt):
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


def check_plan(plan, expected, run, attempt):
    require(digest(plan) == expected and positive(plan.get("schema")) and plan["schema"] == 1, "Plan changed")
    require(positive(plan["run"]) and positive(plan["attempt"]) and (plan["run"], plan["attempt"]) == (run, attempt), "Stale QA attempt")
    mode = plan["mode"]
    require(mode in {"pr", "stable"}, "A trial cannot qualify a candidate")
    targets = PR if mode == "pr" else STABLE
    fixed = plan["audit"].get("design", {}).get("fixed")
    if fixed is not None:
        import design_schema
        require(mode == "pr" and "exploration" not in plan, "Unexpected fixed selection")
        rows = []
        for row in plan["change"]["diff"]:
            require(row["incomplete"] is False, "Incomplete fixed change")
            lines = row["patch"].splitlines()
            rows.append(dict(row, filename=row["path"], additions=sum(l.startswith("+") for l in lines),
                             deletions=sum(l.startswith("-") for l in lines)))
        design_schema.validate_design(plan["audit"]["design"], rows)
        targets = set(fixed["targets"])
        require(any(item["key"] == "common.smoke" for item in plan["cases"]), "Changed fixed selection")
        require(design_schema.fixed_cases(plan["cases"], fixed) == plan["cases"]
                and plan["probe"] == design_schema.fixed_probe(plan["cases"], fixed),
                "Changed fixed selection")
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
    signed = audit.get("design", {})
    if "infrastructure" in signed or "infrastructure" in audit:
        from design_schema import INFRASTRUCTURE
        proof = audit.get("infrastructure")
        require(mode == "pr" and signed.get("infrastructure") == list(INFRASTRUCTURE)
                and isinstance(proof, dict) and set(proof) == {"run", "attempt", "artifact", "tree"}
                and all(positive(proof[k]) for k in ("run", "attempt", "artifact"))
                and isinstance(proof["tree"], str) and re.fullmatch("[a-f0-9]{40}", proof["tree"]),
                "Missing signed infrastructure requirement or measurements")
    special = signed.get("protocol") in ("migration", "beta-update")
    if special:
        require({"common.smoke", "common.two-window-restart"} <= keys
                and set(AUTOMATION_DEVICE_EXCLUSIONS) <= set(DAYLIGHT)
                and not (set(DAYLIGHT) - set(AUTOMATION_DEVICE_EXCLUSIONS) - keys)
                and "daylight_excluded" in audit and "daylight_tests" in audit,
                "Missing pinned Daylight evidence")
    if "daylight_excluded" in audit:
        omitted = sorted(AUTOMATION_DEVICE_EXCLUSIONS) if special else sorted(set(DAYLIGHT) - keys)
        require(mode == "pr" and omitted and audit["daylight_excluded"] == omitted,
                "Invalid Daylight exclusion")
    order = plan.get("order")
    require(isinstance(order, list) and len(order) == len(keys) and set(order) == keys,
            "Execution order must cover every audited case exactly once")
    for item in items:
        require(mode in item["modes"] and targets.intersection(item["targets"]),
                "Case does not apply to this plan")
        if item["key"] in COMMON:
            require(item["required"] is True and item["automation"] == "auto"
                    and set(item["targets"]) >= targets and item["steps"] == COMMON[item["key"]][1],
                    "Weakened common case")
    require(audit["head"] == plan["head"] and audit["approved"] is True
            and audit["findings"] == [] and audit["digest"] == digest(items)
            and audit["candidates"] == digest(plan["candidates"]), "Audit does not cover plan")
    if mode == "pr":
        require(positive(audit["review_id"]) and audit["review_id"] == plan["review_id"]
                and positive(plan["pr"]) and positive(plan.get("pr_author")), "Missing PR identity or dedicated review")
        require(positive(plan["source_run"]) and {c["run"] for c in plan["candidates"].values()} ==
                {plan["source_run"]} and len({c["attempt"] for c in plan["candidates"].values()}) == 1
                and len({c["artifact"] for c in plan["candidates"].values()}) == len(targets),
                "Mixed or duplicate PR candidates")
    else:
        sessions = [audit["author"], audit["reviewer"], plan["executor"]]
        require(all(sessions) and len(set(sessions)) == len(sessions), "Independent sessions required")
        if "full_review" in audit or "reviewed_full" in audit:
            proof = audit["full_review"]
            count = proof["create"]["count"]
            require(positive(count) and count <= len(items) == proof["audit"]["count"]
                    and proof["created"] == digest({k: proof[k] for k in ("base", "head", "parts", "create")})
                    and "comparison" not in audit and "reviewed_diff" not in audit
                    and proof["base"] == plan["base"] and proof["head"] == plan["head"]
                    and proof["audit"]["cases"] == digest(items)
                    and proof["create"]["cases"] == digest(items[:count])
                    and proof["impact"] == digest(audit["impact"])
                    and digest(proof) == audit.get("reviewed_full"), "Changed full review")
            parts = proof["parts"]
            require(1 <= len(parts) <= 8 and len(set(parts)) == len(parts)
                    and all(re.fullmatch("[a-f0-9]{64}", v) for v in parts), "Invalid full review inventory")
            for role in ("create", "audit"):
                records = proof[role]["records"]
                require([r["part"] for r in records] == parts and all(
                    re.fullmatch("[a-f0-9]{64}", r["prompt"]) and isinstance(r["summary"], str)
                    and 0 < len(r["summary"].strip())
                    and len(r["summary"].encode()) <= 2048 for r in records), "Missing full review records")
        if "comparison" in audit or "reviewed_diff" in audit:
            info = audit.get("comparison", {})
            require(info.get("base") == plan["base"] and info.get("head") == plan["head"]
                    and positive(info.get("paths")) and type(info.get("excerpts")) is int
                    and 0 <= info["excerpts"] <= info["paths"]
                    and re.fullmatch("[a-f0-9]{64}", info.get("digest", ""))
                    and info["digest"] == audit.get("reviewed_diff"),
                    "Unverified Stable comparison")


def binding(plan, target, item):
    return {
        "plan": digest(plan), "run": plan["run"], "attempt": plan["attempt"],
        "target": target, "candidate": plan["candidates"][target],
        "key": item["key"], "case_digest": digest(item), "expect": item["expect"],
    }


def png(data):
    """Check the 8-bit, non-interlaced PNG scanlines produced by the adapters."""
    require(data[:8] == b"\x89PNG\r\n\x1a\n", "Expected a screenshot")
    pos, pixels = 8, bytearray()
    while pos + 12 <= len(data):
        size, kind = struct.unpack(">I4s", data[pos:pos + 8])
        end = pos + size + 12
        require(end <= len(data) and zlib.crc32(data[pos + 4:end - 4]) ==
                int.from_bytes(data[end - 4:end], "big"), "Invalid screenshot chunk")
        if pos == 8:
            require(kind == b"IHDR" and size == 13, "Missing screenshot header")
            width, height, depth, color, method, filtering, interlace = struct.unpack(">2I5B", data[16:29])
            channels = {0: 1, 2: 3, 4: 2, 6: 4}
            require(depth == 8 and color in channels and method == filtering == interlace == 0,
                    "Unsupported screenshot format")
            stride = 1 + width * channels[color]
            expected = stride * height
            require(64 <= width <= 8192 and 64 <= height <= 8192 and expected <= 64 * 1024**2,
                    "Invalid screenshot dimensions")
        elif kind == b"IDAT":
            pixels.extend(data[pos + 8:end - 4])
        elif kind == b"IHDR":
            raise ValueError("Repeated screenshot header")
        if kind == b"IEND":
            require(end == len(data) and size == 0 and pixels, "Incomplete screenshot")
            decoder = zlib.decompressobj()
            try:
                scanlines = decoder.decompress(pixels, expected + 1)
            except zlib.error as exc:
                raise ValueError("Invalid screenshot data") from exc
            require(decoder.eof and not decoder.unused_data and len(scanlines) == expected
                    and all(value <= 4 for value in scanlines[::stride]), "Invalid screenshot scanlines")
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
    if "probe" in plan and "feedback" not in plan:
        return [plan["probe"]] if target in plan["probe"]["targets"] else []
    items = {c["key"]: c for c in plan["cases"]}
    ordered = [items[k] for k in plan.get("order", items)]
    if "exploration" in plan:
        ordered.append(plan["exploration"])
    if "action" in plan.get("feedback", {}):
        ordered.append(plan["feedback"]["action"])
    return [item for item in ordered if target in item["targets"]]


def record(plan, target, rows, root):
    items = {case["key"]: case for case in batch(plan, target)}
    for row in rows:
        item = items[row["key"]]
        row.update(binding(plan, target, item))
        row["evidence"] = {name: proof_file(root, name) for name in row["evidence"]}
    (root / "results.json").write_bytes(canonical(rows))


def check_log(row, item, root, used, identity):
    require(isinstance(row["evidence"], dict), "Invalid evidence list")
    logs = []
    pictures = {}
    for name, sha in row["evidence"].items():
        require(name not in used and proof_file(root, name) == sha, "Reused or altered evidence")
        used.add(name)
        if name.endswith(".png"):
            png((root / name).read_bytes())
            pictures[name] = sha
        else:
            logs.append(read_json(root / name))
    require(len(logs) == 1, "Expected one action log")
    log = logs[0]
    require(log.get("binding") == digest(identity) and log.get("screens") == pictures,
            "Action log does not cover this execution and its screenshots")
    require(log["steps"] == item["steps"] and all(
        canonical(log[k]) == canonical(row[k])
        for k in ("key", "observed", "version", "build_id", "status", "duration_ms")
    ), "Action log is inconsistent")
    require(len(log["evidence"]) == len(row["evidence"]) and
            set(log["evidence"]) == set(row["evidence"]), "Incorrect evidence index")
    return log, pictures


def check_proof(row, item, root, used, builds, identity):
    log, pictures = check_log(row, item, root, used, identity)
    events = iter(log["events"])
    build = row["candidate"]
    abi = "aarch64" if row["target"].endswith("arm64") else "x86_64"

    def boot(expected):
        actual = next(events, {}).get("boot", {})
        require(actual.get("abi") == abi and actual.get("version") == expected["version"]
                and actual.get("build_id") == actual.get("platform_id") == expected["build_id"]
                and actual.get("floorp_version") == expected["floorp_version"]
                and re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", actual.get("build_id2", "")) and ("build_id2" not in expected
                or expected["build_id2"] == actual["build_id2"]), "Wrong running build")
        # The unsigned package has no release manifest. Its generated BuildID2
        # must still be identical across every launch of the same artifact.
        require(builds.setdefault(expected["head"], actual["build_id2"]) == actual["build_id2"],
                "Inconsistent Floorp BuildID2")
        return actual["build_id2"]

    if item["automation"] == "generated":
        from design_schema import validate_steps
        validate_steps(item["steps"])
        launches = 1 + sum(s["op"] == "restart" for s in item["steps"])
        for _ in range(launches):
            boot(build)
            require(canonical(next(events, None)) == b'{"exit":0}', "Unclean generated run")
        labels = row["observed"]["captures"]
        require(not list(events) and set(labels) == {f"s{i}" for i in range(len(item["steps"]))}
                and len(labels) == len(pictures) and set(labels.values()) == set(pictures)
                and all(name.endswith("-" + label + ".png") for label, name in labels.items())
                and canonical(row["observed"]["trace"]) == canonical([
                    {"op": s["op"], "actual": s["expect"]} for s in item["steps"]
                ]), "Generated trace or image coverage mismatch")
        return
    if item["automation"] == "browser":
        key = item["key"]
        if item["fixture"] == "previous-stable":
            boot(build["previous"])
            require(canonical(next(events, None)) == b'{"exit":0}', "Previous quit failed")
        restart = key in {"pwa.readonly-address", "common.two-window-restart", "pwa.confirm-removal", "pwa.reset-deleted-container",
                          "workspaces.restored-sidebar-workspaces", "workspaces.upgrade-workspace-backup"}
        for _ in range(2 if restart else 1):
            boot(build)
            require(canonical(next(events, None)) == b'{"exit":0}', "Candidate quit failed")
        require(list(events) == [], "Unexpected browser events")
        scenario_evidence(key, row["observed"], pictures, root)
        return

    first = boot(build["previous"] if "update" in item["steps"] else build)
    expected_screens, saved, backup = 1, None, None
    for step in item["steps"]:
        if step in ("restart", "update"):
            require(canonical(next(events, None)) == b'{"exit":0}', "Missing clean shutdown")
            if "prefs" in item["steps"][:item["steps"].index(step)]:
                saved = next(events, {}).get("session_sha256", "")
                require(re.fullmatch("[0-9a-f]{64}", saved), "Missing persisted session")
            require((boot(build) != first) == (step == "update"), "Unexpected build transition")
            expected_screens += 1
        expected = {"step": step, "observed": dict.fromkeys(OPERATIONS[step], True)}
        actual = next(events, {})
        if step == "pwa-cancel":
            prompt = actual.get("prompt")
            require(actual.get("navigation") in ("menu", "sidebar") and positive(actual.get("viewport_css_px"))
                    and isinstance(prompt, str) and prompt.endswith("-prompt.png") and prompt in pictures
                    and len(set(pictures.values())) == 2, "Missing navigation or distinct Web Apps prompt")
            expected.update(navigation=actual["navigation"], viewport_css_px=actual["viewport_css_px"], prompt=prompt)
            expected_screens += 1
        if step == "recent-backup":
            page, backup = actual.get("page"), actual.get("backup_sha256", "")
            require(actual.get("navigation") in ("menu", "sidebar") and positive(actual.get("viewport_css_px"))
                    and isinstance(page, str) and page.endswith("-page.png") and page in pictures
                    and positive(actual.get("backup_click_ms"))
                    and actual["backup_click_ms"] <= min(CLICK_WINDOW_MS, row["duration_ms"])
                    and len(set(pictures.values())) == 2 and re.fullmatch("[0-9a-f]{64}", backup),
                    "Missing manual backup, current page or Settings record")
            expected.update(navigation=actual["navigation"], viewport_css_px=actual["viewport_css_px"],
                            page=page, cached_before_save="first", backup_sha256=backup, history=EXPECTED_HISTORY,
                            backup_click_ms=actual["backup_click_ms"])
            expected_screens += 1
        require(canonical(actual) == canonical(expected), "Missing or failed operation")
    tail = [{"exit": 0}]
    if "pwa-cancel" in item["steps"]:
        tail.append({"pwa_store_sha256": STORE_DIGEST})
    if backup:
        tail.append({"persisted_backup_sha256": backup})
    if saved:
        # Both restart and upgrade require the exact pre-launch digest,
        # independently of the tab and preference observations.
        tail.append({"consumed_sha256": saved})
    require(len(pictures) == expected_screens and canonical(list(events)) == canonical(tail),
            "Incomplete shutdown or session consumption evidence")


REOPEN_STAGES = {
    "tabs": [["Settings", page] for page in ("Last", "First", "Last")],
    "selected": ["Last", "First", "Last"], "index": [2, 1, 2],
    "behind": [["First"], [], ["First"]], "ahead": [[], ["Last"], []],
    "back": [True, False, True], "forward": [False, True, False],
}


def history_checkpoints(data, key):
    """Require a bound record and three screenshots for a backup reopen."""
    fields = data.get("history")
    require(isinstance(fields, tuple), "Missing reopen checkpoints")
    result = unique(fields)
    require(set(result) == {"click_ms", "saved_sha256", "reopened_sha256", "back", "forward"}
            and positive(result["click_ms"]) and result["click_ms"] <= CLICK_WINDOW_MS
            and isinstance(result["saved_sha256"], str)
            and re.fullmatch("[0-9a-f]{64}", result["saved_sha256"])
            and result["saved_sha256"] == result["reopened_sha256"],
            "Invalid backup interval or record identity")
    screens = [data["screenshot"], result["back"], result["forward"]]
    require(all(isinstance(value, str) for value in screens), "Missing history screenshots")
    images = [base64.b64decode(value, validate=True) for value in screens]
    require(len(set(images)) == 3, "Repeated history screenshot")
    for image in images[1:]:
        png(image)
    if key == "workspaces.reopen-recent-backup":
        fields = data.get("stages")
        require(isinstance(fields, tuple) and canonical(unique(fields)) == canonical(REOPEN_STAGES),
                "Incorrect restored tab or history transitions")
        result["stages"] = dict(fields)
    return result


# The values are observed before each transition, not reconstructed from
# the final state. The independent observer also checks the PNGs.
CHECKPOINTS = {
    "pwa.readonly-address": {
        phase + "_" + observation: True
        for phase in ("initial", "restarted")
        for observation in ("readonly", "styles", "double_click", "selection",
                            "copied", "unchanged", "stationary", "moved")
    },
    "workspaces.archive-history": dict(archived=["B"], remaining=[], restored=["B"], tabs=2,
        selected=1, containers=[1, 1, 1, 2, 2, 2], positions=[2, 1, 2, 2, 1, 2],
        sequence=["Last", "First", "Last"] * 2, back=[True, False, True] * 2,
        forward=[False, True, False] * 2, other=["Other"]),
    "workspaces.container-history": dict(containers=[1]*5, selected=[True]*5,
        sequence=["Last", "First", "about:blank", "First", "Last"], added_tabs=1,
        positions=[3, 2, 1, 2, 3], entries=3, initial_forward=False, blank_back=False, final_forward=False),
    "pwa.confirm-removal": dict(initial=["qa-sample-0", "qa-sample-1"], dialog="QA Blue App",
        immediate=["qa-sample-1"], reloaded=["qa-sample-1"], restarted=["qa-sample-1"],
        menu=["qa-sample-1"], before_restart=["https://example.invalid/floorp-qa:1", "qa-sample-1", 1],
        after_restart=["https://example.invalid/floorp-qa:1", "qa-sample-1", 1]),
    "pwa.reset-deleted-container": dict(renamed=["QA Ocean", "QA Red App"],
        deleted_warning=True, reset_warning=False, restarted_warning=False,
        restarted=["qa-sample-0", "QA Ocean", 0, "qa-sample-1", "QA Red App", 0]),
    "workspaces.restored-sidebar-workspaces": dict(initial=["First", "Last"], selected="Last",
        switches=["First", "Last", "Other", "Last"], b_tabs=["Other"],
        b_bookmarks=["Other", "Other"], a_bookmarks=["Last", "Last"],
        vertical_and_sidebar_visible=True, closed_before=1, closed_after=0, restored_count=1),
    "workspaces.upgrade-workspace-backup": dict(visible="First", hidden="Other", after_reset=[],
        settings_open=True, last_count=1, other_count=1, sequence=["Last", "First", "Last"]),
    "workspaces.reopen-layout": dict(group=["One", "Two"], split=["Left", "Right"],
        source_label="QA Pair", restored_labels=["QA Pair"], restored_members=["One", "Two"],
        restored_split=["Left", "Right"], restored_urls=["One", "Two", "Left", "Right"],
        cleared=["Settings"], collapsed=["Settings", "Left", "Right"], hidden=["One", "Two"],
        expanded_count=5, expanded_label="QA Pair", expanded_members=["One", "Two"],
        expanded_tabs=["Settings", "One", "Two", "Left", "Right"],
        selected="Left", visible_panes=["Left", "Right"], panes_outside_group=True),
    "common.two-window-restart": dict(before=[["First", "Last", "Last"], ["One", "Two", "One"]],
        after=[["First", "Last", "Last"], ["One", "Two", "One"]], windows=2),
}


# Keep the main build/contact sheet and the named transition images separate.
CHECKPOINT_VIEWS = {
    "pwa.readonly-address": "initial_selection initial_paste restarted_selection restarted_paste",
    "workspaces.archive-history": "before archived restored back forward activated second_back second_forward removed other",
    "workspaces.container-history": "last back_first blank forward_first forward_last",
    "pwa.confirm-removal": "initial dialog immediate reloaded restarted menu",
    "pwa.reset-deleted-container": "renamed deleted_warning reset restarted",
    "workspaces.restored-sidebar-workspaces": "initial first last other returned",
    "workspaces.upgrade-workspace-backup": "initial reset reopened",
    "workspaces.reopen-layout": "initial cleared reopened collapsed expanded panes",
    "common.two-window-restart": "before before_b after after_b",
}


# The two pinned automation protocols were reviewed only against these existing
# native cases. A future matrix addition is never covered by this frozen list.
AUTOMATION_DEVICE_EXCLUSIONS = (
    "daylight.elevated-channel", "daylight.full-mar-package", "daylight.macos-channel",
    "daylight.product-isolation", "daylight.scheduled-delivery", "daylight.signed-full-update",
    "daylight.update-route",
)


# A maintainer must retain the native logs behind each digest for independent
# inspection. The controller can check the shape and consistency, not their truth.
DAYLIGHT = {
    "daylight.update-route": {
        "empty_feed": "no-offer", "invalid_abi": "no-request",
        "foreign_channel": "no-request", "stable": "unchanged",
    },
    # Nine common stages per CPU. Linux channel controls are added only
    # to the per-target copy in daylight_checks, never to this mapping.
    "daylight.signed-full-update": {
        "valid": "updated-once", "retry": "updated-once", "same": "suppressed",
        "older": "suppressed", "mismatch": "no-updater", "stable_mar": "verification-failed",
        "starlight_mar": "verification-failed", "modified_mar": "verification-failed",
        "stable_receives_daylight": "rejected",
    },
    "daylight.elevated-channel": {
        **dict.fromkeys("missing_file missing_key empty stable multiple".split(), "UPDATE_SETTINGS_FILE_CHANNEL"),
        "valid": "updated-once",
    },
    "daylight.scheduled-delivery": {
        "manual": "read-only", "early": "read-only", "eligible": "reserved-once",
        "failure": "no-rebuild", "resume": "five-added", "published": "immutable-non-latest",
        "stable": "unchanged", "feeds": "unchanged",
        **dict.fromkeys("busy replay altered missing invalid".split(), "no-publication"),
    },
    "daylight.full-mar-package": {
        "receipt_match": "matched",
        **dict.fromkeys(("signer_revision", "tree_digest", "helper_mode",
                         "candidate_digest", "missing_receipt"), "no-handoff"),
        **dict.fromkeys("digest commit companion platform sequence machine_version header".split(), "no-handoff"),
        "retention": "approved", "unsigned": "rejected-unpublished", "metadata": "matched",
        **dict.fromkeys(["linux", "windows", "universal"], "MAR1/0/floorp-daylight/163.0"),
    },
    "daylight.macos-channel": {
        **{f"{path}_{value}": "UPDATE_SETTINGS_FILE_CHANNEL"
           for path in ("framework", "pending")
           for value in "absent nil null_utf8 empty stable starlight multiple".split()},
        "framework_valid": "accepted", "pending_valid": "accepted", "signed_app": "updated-once",
    },
    "daylight.product-isolation": {
        **dict.fromkeys("actor ref rerun queued_release foreign_artifact zip_hash apple_profile".split(),
                        "no-submission"),
        "default": "no-signing-or-retention", "trust": "verified", "stable_first": "isolated",
        "daylight_first": "isolated", "uninstall": "stable-unchanged",
    },
}


def daylight_checks(key, target):
    checks = DAYLIGHT[key].copy()
    if key == "daylight.signed-full-update" and target == "linux-x64":
        for stage in ("channel_missing", "channel_foreign"):
            checks[stage] = "UPDATE_SETTINGS_FILE_CHANNEL"
    if key == "daylight.product-isolation" and target == "windows-x64":
        checks.update(unsigned_dll="no-repack", replaced_dll="no-repack", extra_file="no-repack",
                      authenticode="verified", browser_hash="matched", updater_hash="matched")
    if key == "daylight.product-isolation" and target == "macos-arm64":
        checks.update(profile="absent", app_id="absent", managed_passkey="absent",
                      forbidden_app_id="rejected", forbidden_passkey="rejected",
                      password_restart="verified", usb_registration="server-verified",
                      usb_sign_in="server-verified", platform_prompt="absent")
    system = {"linux-x64": "Linux", "windows-x64": "WINNT", "macos-arm64": "Darwin"}[target]
    cpus = ["x86_64", "aarch64"] if system == "Darwin" else ["x86_64"]
    if key in {"daylight.full-mar-package", "daylight.scheduled-delivery"}:
        return checks
    expected = {}
    for cpu in cpus:
        if key == "daylight.update-route":
            checks["route"] = f"https://updates.floorp.app/browser/daylight/{system}/{cpu}/update.xml"
        expected.update({f"{cpu}.{name}": value for name, value in checks.items()})
    return expected


# Bind both negative controls and the final retry to the original signed
# input. Independent inspection of the native logs remains mandatory.
LINUX_UPDATE_CHANNELS = {
    "x86_64.valid": "floorp-daylight",
    "x86_64.channel_missing": "absent",
    "x86_64.channel_foreign": "foreign",
    "x86_64.retry": "floorp-daylight",
}


DELIVERY_COUNTS = {
    "eligible": {"reservations": 1},
    "failure": {"rebuilds": 0},
    "resume": {"uploads": 5, "replacements": 0},
    "published": {"patches": 1, "downloads": 6, "assets": 6, "latest_changes": 0},
}


def daylight_fields(key, target, name):
    fields = set("status artifact input_sha256 before after log_sha256".split())
    if key == "daylight.scheduled-delivery":
        fields.add("source_head")
        fields.update(DELIVERY_COUNTS.get(name, {}))
    if (key == "daylight.signed-full-update" and target == "linux-x64"
            and name in LINUX_UPDATE_CHANNELS):
        fields.update(("channel", "profile_before", "profile_after",
                       "replacement_launched", "replacement_launches"))
    return fields


def check_linux_update(records):
    original = records["x86_64.valid"]
    marker = original["profile_before"]
    require(isinstance(marker, str) and re.fullmatch("[0-9a-f]{64}", marker),
            "Invalid Linux Daylight profile marker")
    for name, channel in LINUX_UPDATE_CHANNELS.items():
        row = records[name]
        launched = channel == "floorp-daylight"
        require(all(row[k] == original[k] for k in ("artifact", "input_sha256", "before")),
                "Linux Daylight control differs from signed input")
        require(row["channel"] == channel and row["replacement_launched"] is launched
                and type(row["replacement_launches"]) is int
                and row["replacement_launches"] == int(launched)
                and row["profile_before"] == row["profile_after"] == marker,
                "Incorrect Linux Daylight channel control")


def daylight_proof(key, data):
    expected = daylight_checks(key, data["target"])
    require(isinstance(data.get("stages"), tuple), "Missing Daylight records")
    stages = unique(data["stages"])
    require(stages.keys() == expected.keys(), "Incomplete Daylight coverage")
    records = {}
    for name, status in expected.items():
        require(isinstance(stages[name], tuple), "Missing Daylight checkpoint")
        row = unique(stages[name])
        require(set(row) == daylight_fields(key, data["target"], name)
                and positive(row["artifact"]) and all(
                    isinstance(row[k], str) and re.fullmatch("[0-9a-f]{64}", row[k])
                    for k in ("input_sha256", "before", "after", "log_sha256")),
                "Missing Daylight artifact or hashes")
        if key == "daylight.scheduled-delivery":
            require(row["source_head"] == data.get("head") and
                    isinstance(row["source_head"], str) and re.fullmatch("[a-f0-9]{40}", row["source_head"]),
                    "Wrong scheduled test revision")
            for field, count in DELIVERY_COUNTS.get(name, {}).items():
                require(type(row[field]) is int and row[field] == count, "Wrong delivery API count")
        # Only the Mac harness may demonstrate a channel-specific earlier rejection.
        early = (key == "daylight.macos-channel" and status == "UPDATE_SETTINGS_FILE_CHANNEL"
                 and row["status"] == "early-channel-rejection")
        require(row["status"] == status or early, "Wrong Daylight outcome")
        require((row["before"] != row["after"]) == (status == "updated-once"),
                "Unexpected Daylight installation change")
        records[name] = row
    # Across the entire target, including all pairs of Linux valid,
    # channel_missing, channel_foreign and retry, require independent logs.
    require(len({row["log_sha256"] for row in records.values()}) == len(expected),
            "Repeated Daylight log")
    if key == "daylight.signed-full-update":
        if data["target"] == "linux-x64":
            check_linux_update(records)
        for name, row in records.items():
            if name.endswith(".retry"):
                original = records[name.removesuffix(".retry") + ".valid"]
                require(all(row[k] == original[k] for k in ("artifact", "input_sha256", "before", "after")),
                        "Daylight retry differs from positive control")
    return records


def check_views(key, data):
    fields = data.get("views")
    require(isinstance(fields, tuple), "Missing checkpoint images")
    views = unique(fields)
    names = "baseline results" if key in DAYLIGHT else CHECKPOINT_VIEWS[key]
    require(set(views) == set(names.split()), "Incorrect checkpoint images")
    history = dict(data["history"]) if key == "workspaces.upgrade-workspace-backup" else {}
    seen = {base64.b64decode(data["screenshot"], validate=True)}
    if history:
        seen.update(base64.b64decode(history[k], validate=True) for k in ("back", "forward"))
    for value in views.values():
        require(isinstance(value, str), "Missing checkpoint image")
        image = base64.b64decode(value, validate=True)
        require(image not in seen, "Repeated checkpoint image")
        png(image)
        seen.add(image)
    return views


def check_stages(key, fields):
    require(isinstance(fields, tuple), "Missing scenario checkpoints")
    stages = unique(fields)
    expected = CHECKPOINTS[key]
    if key == "workspaces.container-history":
        saved = stages.get("saved_sha256")
        require(isinstance(saved, str) and re.fullmatch("[a-f0-9]{64}", saved), "Missing container backup digest")
        expected = dict(expected, saved_sha256=saved, reopened_sha256=saved)
    if key == "pwa.reset-deleted-container":
        created = stages.get("created_container")
        require(positive(created) and created != 1, "Expected a new temporary container")
        expected = dict(expected, created_container=created, saved_container=created)
    require(canonical(stages) == canonical(expected), "Incorrect scenario checkpoints")
    return stages


def scenario_evidence(key, measured, pictures, root):
    """Recompute all transition oracles against files in the bound action log."""
    labels = measured["captures"]
    require(set(labels.values()) == set(pictures) and len(labels) == len(pictures),
            "Unbound scenario images")
    def image(name):
        return base64.b64encode((root / labels[name]).read_bytes()).decode()
    data = dict(screenshot=image("contact"), stages=tuple(measured["stages"].items()))
    expected = {"contact"}
    if key in {"workspaces.reopen-recent-backup", "workspaces.upgrade-workspace-backup"}:
        expected.update(("back", "forward"))
        data["history"] = tuple(dict(measured["history"], back=image("back"), forward=image("forward")).items())
        history_checkpoints(data, key)
    if key in CHECKPOINTS:
        check_stages(key, data["stages"])
        views = CHECKPOINT_VIEWS[key].split()
        expected.update(views)
        data["views"] = tuple((name, image(name)) for name in views)
        check_views(key, data)
    require(expected == set(labels), "Unexpected scenario image")


def inspect_results(plan, roots):
    """Require complete machine evidence for every applicable target."""
    expected = set(plan["probe"]["targets"]) if "probe" in plan and "feedback" not in plan else set(plan["candidates"])
    require(set(roots) == expected, "Incomplete runner set")
    device_logs = set()
    summary = {"results": [], "investigate": []}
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
            require(status in {"blocked", "fail", "pass"}, "Unknown result")
            if status == "fail":
                raise ValueError("Product failure requires correction and a new run")
            if status == "pass":
                require(item["automation"] in {"auto", "browser", "generated"} and positive(row["duration_ms"])
                        and (row["version"], row["build_id"]) == (build["version"], build["build_id"])
                        and (item["automation"] in {"browser", "generated"} or canonical(row["observed"]) == canonical(item["expect"])),
                        "Measured values differ from the audited expectation")
                check_proof(row, item, root, used, builds, identity)
            elif item["required"]:
                raise ValueError(f"Required case blocked on {target}: {item['key']}")
            else:
                summary["investigate"].append([target, item["key"], status])
            summary["results"].append({
                k: row[k] for k in ("target", "key", "duration_ms", "status", "observed")
            })
        # Device rows cannot come from the PR product. Only separate signed
        # lab bundles for the final plan can discharge those obligations.
        for key, item in list(todo.items()):
            if (item["automation"] != "device" or key not in DAYLIGHT or
                    plan["mode"] != "pr" or "feedback" not in plan):
                continue
            import device
            import device_delivery
            verified = device.verify(plan, target, item, root / key, device_delivery.key(), used=device_logs)
            summary["results"].append({k: verified[k] for k in (
                "target", "key", "duration_ms", "status", "observed")})
            del todo[key]
        require(not todo, "Missing planned results")
    return summary


def aggregate(plan, roots):
    return inspect_results(plan, roots)
