# SPDX-License-Identifier: MPL-2.0
"""Closed schema for versioned Floorp QA matrices and Stable case additions."""

import re
import subprocess
from pathlib import Path, PurePosixPath

import yaml

PR = {"linux-x64", "windows-x64", "macos-arm64"}
STABLE = PR | {"linux-arm64", "macos-x64"}
OPERATIONS = {
    "startup": ["ready"],
    "navigate": ["loaded"],
    "tabs": ["tab_roundtrip"],
    "windows": ["window_roundtrip"],
    "sidebar": ["sidebar_toggled"],
    "pwa-cancel": ["apps_listed", "app_selected", "removal_cancelled", "apps_reloaded"],
    "recent-backup": ["first_page_saved", "followed_link", "manual_backup", "current_history"],
    "prefs": ["pref_changed", "tabs_seeded"],
    "restart": ["clean_restart"],
    "update": ["updated"],
    "restore": ["pref_saved", "session_restored", "tab_order", "tab_selected", "closed_tab_absent"],
    "restored-sidebar": ["layout_restored", "tab_switch"],
}
# Mandatory sequences are policy on the controller. A PR cannot remove or
# demote the common cases by editing its own YAML.
COMMON = {
    "common.smoke": ({"pr", "stable"}, ["startup", "navigate", "tabs"]),
    "common.session": ({"stable"}, ["startup", "windows", "prefs", "restart", "restore"]),
    "common.upgrade": ({"stable"}, ["startup", "prefs", "update", "restore"]),
}
FIELDS = {
    "key", "spec", "purpose", "modes", "targets", "exclusions", "required",
    "automation", "fixture", "steps", "expect", "observation", "cleanup",
}
ID = re.compile(r"[A-Za-z][A-Za-z0-9-]{0,47}")
GENERATION_RULES = """
Generate up to twelve new required Stable cases for uncovered changes.
Use the same fields as the supplied flat cases. Omit source. Choose a unique
key delta.<short-kebab-name>, modes ["stable"], required true and a spec
path in this revision. List the affected targets and give exclusions as a
map from every omitted Stable target to its reason. Use automation "auto"
with fixture "fresh" and distinct operation names starting with startup.
If testing persistence, end with prefs, restart, restore. To check a restored
vertical layout, include sidebar before prefs and append restored-sidebar.
Use pwa-cancel only as startup, pwa-cancel in a fresh profile to check
that cancelling removal preserves two synthetic web apps. It does not
confirm removal or exercise native registration. Use recent-backup only
as startup, recent-backup in a fresh profile to verify the current history
and Back entry in a manual backup with Workspaces disabled. Use the fixture
"previous-stable" only with startup, prefs, update, restore. Set expect to
the union of the operation fields, each true. Flag unsupported effects as gaps in your impact analysis. Never invent operations.
"""


def require(valid: bool, reason: str) -> None:
    if not valid:
        raise ValueError(reason)


class MatrixLoader(yaml.SafeLoader):
    """Reject duplicate keys, aliases and deep structures before construction."""

    depth = 0

    def compose_node(self, parent, index):
        require(self.depth < 6, "Matrix nested too deeply")
        event = self.peek_event()
        require(not getattr(event, "anchor", None) and not getattr(event, "tag", None),
                "YAML references and explicit tags are not allowed")
        self.depth += 1
        node = super().compose_node(parent, index)
        self.depth -= 1
        if node.tag == "tag:yaml.org,2002:bool":
            require(node.value in ("true", "false"), "Use lowercase true or false")
        return node

    def construct_mapping(self, node, deep=False):
        result = {}
        for key, value in node.value:
            name = self.construct_object(key)
            require(isinstance(name, str) and name not in result, "Invalid or repeated YAML key")
            result[name] = self.construct_object(value, deep=deep)
        return result


def _load(raw: str) -> dict:
    require(isinstance(raw, str) and len(raw.encode()) <= 65536, "Invalid or oversized matrix")
    try:
        doc = yaml.load(raw, Loader=MatrixLoader)
    except (yaml.YAMLError, RecursionError, ValueError) as error:
        raise ValueError("Invalid YAML matrix") from error
    require(isinstance(doc, dict) and set(doc) == {"area", "items"}, "Expected area and items")
    require(isinstance(doc["area"], str) and re.fullmatch(r"[a-z][a-z0-9-]{0,47}", doc["area"]),
            "Invalid feature namespace")
    require(isinstance(doc["items"], list) and 0 < len(doc["items"]) <= 100, "Invalid items")
    return doc


def _text(value: object) -> bool:
    return isinstance(value, str) and len(value) <= 1024 and value.isprintable() and bool(value.strip())


def _names(values: list, allowed: set) -> set:
    require(isinstance(values, list) and values and all(_text(v) for v in values),
            "Expected a non-empty list of names")
    names = set(values)
    require(names <= allowed and len(names) == len(values), "Unknown or duplicate name")
    return names


PANEL_RESTART = "panel-sidebar.preference-roundtrip"


def panel_steps():
    """Fixed controller expectations for both directions of the Stable preference change."""
    from design_schema import validate_steps

    def step(op, **values):
        return dict(op=op, expect=dict(named=True, tablist=True, **values))

    def inspect(enabled):
        return step("inspect_sidebar", panel=enabled, panelEnabled=enabled, private=False,
                    vertical=False, sidebar=False, sidebarOpen=False, sidebarVisible=False)

    steps = [inspect(True)]
    for enabled in (False, True):
        steps.extend([step("panel_on" if enabled else "panel_off", panel=enabled),
                      inspect(enabled), step("restart", windows=1, selected=1, tabs=1,
                                             page="blank", private=False, vertical=False),
                      inspect(enabled)])
    validate_steps(steps)
    return steps


def _check(item: dict, paths: set[str]) -> None:
    require(isinstance(item, dict) and set(item) == FIELDS, "Unknown or missing case fields")
    require(all(_text(item[k]) for k in ("spec", "purpose", "observation", "cleanup")),
            "A case needs a spec, purpose, observation method and cleanup")
    spec = item["spec"]
    require(spec in paths and not spec.startswith("/") and ".." not in spec.split("/")
            and "_qa" not in spec.split("/"), "Expected a tracked specification or test path")
    require(type(item["required"]) is bool, "Expected boolean required")
    modes = _names(item["modes"], {"pr", "stable"})
    eligible = STABLE if "stable" in modes else PR
    targets = _names(item["targets"], eligible)
    require("pr" not in modes or targets & PR, "PR case without a PR target")
    exclusions = item["exclusions"]
    require(isinstance(exclusions, dict) and set(exclusions) == eligible - targets
            and all(_text(reason) for reason in exclusions.values()), "Explain every excluded target")

    fixture, steps, expect = item["fixture"], item["steps"], item["expect"]
    require(fixture == "fresh" or (fixture == "previous-stable" and modes == {"stable"}),
            "Unsupported profile fixture")
    require(isinstance(expect, dict), "Missing observation criteria")
    if item["key"] == PANEL_RESTART:
        require(item["automation"] == "fixed-sequence" and item["required"] and fixture == "fresh"
                and modes == {"stable"} and targets == STABLE and spec == "tools/agentic_qa/packaged-restart.md"
                and steps == [s["op"] for s in panel_steps()] and all(type(v) is bool for v in expect.values())
                and expect == dict(initial=True, disabled=False, restored_disabled=False,
                                   enabled=True, restored_enabled=True), "Invalid panel restart contract")
        return
    if item["automation"] in {"browser", "device"}:
        from contract import CHECKPOINTS, DAYLIGHT
        key = item["key"]
        if item["automation"] == "device":
            require(key in DAYLIGHT and modes == {"pr"} and fixture == "fresh", "Unknown device case")
        else:
            require(key in CHECKPOINTS or key == "workspaces.reopen-recent-backup", "Unknown browser case")
            require((fixture == "previous-stable") == (key == "workspaces.upgrade-workspace-backup"),
                    "Incorrect browser fixture")
        require(item["required"], "Cannot demote a scenario")
        require(isinstance(steps, list) and 0 < len(steps) <= 12 and all(map(_text, steps))
                and set(expect) == {"criterion"} and _text(expect["criterion"]),
                "Scenarios need instructions and an explicit evidence criterion")
        return
    require(item["automation"] == "auto", "Unknown automation mode")
    operations = _names(steps, set(OPERATIONS))
    require(steps[0] == "startup", "Launch the package before operating it")
    if "pwa-cancel" in operations:
        require(fixture == "fresh" and steps == ["startup", "pwa-cancel"],
                "PWA settings need a separate profile")
    if "recent-backup" in operations:
        require(fixture == "fresh" and steps == ["startup", "recent-backup"],
                "Backup settings need a separate profile")
    if fixture == "previous-stable":
        require(steps == COMMON["common.upgrade"][1], "Use the previous Stable profile sequence")
    else:
        require("update" not in operations, "An update needs the previous Stable")
        if operations & {"prefs", "restart", "restore", "restored-sidebar"}:
            suffix = ["prefs", "restart", "restore"]
            if "restored-sidebar" in operations:
                require("sidebar" in operations, "Set the sidebar layout before verifying it")
                suffix.append("restored-sidebar")
            require(steps[-len(suffix):] == suffix, "Invalid restart sequence")
    fields = {field for step in steps for field in OPERATIONS[step]}
    require(set(expect) == fields and all(v is True for v in expect.values()),
            "Expected all deterministic observations for exactly these operations")


def discover(files: dict[str, str], paths: set[str]) -> list[dict]:
    """Read only the supplied revision. Never follow paths supplied by case data."""
    require(len(files) <= 128, "Too many matrices")
    cases = {}
    for path, raw in files.items():
        require(_text(path) and "\\" not in path, "Invalid matrix path")
        file = PurePosixPath(path)
        require(file.as_posix() == path and not file.is_absolute() and ".." not in file.parts
                and file.parts.count("_qa") == 1 and file.parent.name == "_qa"
                and re.fullmatch(r"[a-z][a-z0-9-]{0,47}\.yaml", file.name),
                "Use a single _qa/<scenario>.yaml path")
        doc = _load(raw)
        area = doc["area"]
        require((area == "common") == (len(file.parts) == 2) and area not in {"delta", "explore"},
                "Invalid use of a reserved namespace")
        for entry in doc["items"]:
            require(isinstance(entry, dict) and isinstance(entry.get("id"), str)
                    and ID.fullmatch(entry["id"]) and "key" not in entry, "Invalid case ID")
            key = area + "." + entry.pop("id")
            require(key not in cases, "Duplicate namespaced case ID")
            item = dict(entry, key=key)
            _check(item, paths)
            if key == PANEL_RESTART:
                # Reuse the typed trace driver and verifier. No operation or
                # observation is taken from the candidate's YAML at runtime.
                require(path == "browser-features/chrome/common/panel-sidebar/_qa/cases.yaml",
                        "Unexpected panel restart source")
                steps = panel_steps()
                item.update(automation="generated", steps=steps,
                            expect={"trace": [dict(op=s["op"], actual=dict(s["expect"])) for s in steps]})
            cases[key] = dict(item, source=path)
    for key, (modes, steps) in COMMON.items():
        item = cases.get(key)
        require(item and item["required"] and item["automation"] == "auto"
                and set(item["targets"]) == STABLE and set(item["modes"]) == modes
                and item["steps"] == steps, f"Missing or weakened {key}")
    return [cases[key] for key in sorted(cases)]


def validate_generated(items: list[dict], paths: set[str]) -> list[dict]:
    """Accept only additive, independently auditable Stable cases."""
    require(isinstance(items, list) and len(items) <= 12, "Invalid generated batch")
    keys = set()
    for item in items:
        _check(item, paths)
        key = item["key"]
        require(isinstance(key, str) and key.startswith("delta.") and ID.fullmatch(key[6:])
                and key not in keys and item["modes"] == ["stable"] and item["required"],
                "Invalid Stable addition")
        keys.add(key)
    return sorted(items, key=lambda item: item["key"])


def local() -> list[dict]:
    """Validate tracked matrices from a trusted checkout, without traversing other directories."""
    root = Path(__file__).resolve().parents[2]
    listing = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=root)
    paths, files = set(), {}
    for record in listing.decode().split("\0"):
        if not record:
            continue
        meta, name = record.split("\t", 1)
        mode, _, stage = meta.split()
        regular = mode in ("100644", "100755") and stage == "0"
        if regular:
            paths.add(name)
        if "_qa" in name.split("/"):
            path = root / name
            require(regular and path.resolve(strict=True) == path and path.stat().st_size <= 65536,
                    "Expected a tracked regular matrix")
            files[name] = path.read_text(encoding="utf-8")
    items = discover(files, paths)
    require(any(c["key"] == PANEL_RESTART for c in items), "Missing mandatory Stable panel restart")
    return items


if __name__ == "__main__":
    items = local()
    print(f"Validated {len(items)} tracked cases.")
