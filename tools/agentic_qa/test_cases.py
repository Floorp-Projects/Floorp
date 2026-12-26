# SPDX-License-Identifier: MPL-2.0

import unittest

import yaml

from cases import COMMON, PR, STABLE, discover, local, validate_generated

COMMON_FILE = "_qa/cases.yaml"
FEATURE = "feature/_qa/cases.yaml"
TRACKED = {item["key"]: item for item in local()}
PATHS = {item["spec"] for item in TRACKED.values()}


def sample(area, keys):
    # Select examples by permanent ID even after file splits and moves.
    entries = []
    for key in keys:
        entry = dict(TRACKED[key])
        entry["id"] = entry.pop("key").split(".")[1]
        entry.pop("source")
        entries.append(entry)
    return yaml.safe_dump({"area": area, "items": entries}, default_flow_style=True, width=65536)


FILES = {
    COMMON_FILE: sample("common", COMMON),
    FEATURE: sample("panel-sidebar", ["panel-sidebar.vertical-tabs"]),
}


def matrix(**edits):
    doc = yaml.safe_load(FILES[FEATURE])
    doc["items"][0].update(edits)
    return {**FILES, FEATURE: yaml.safe_dump(doc)}


class MatrixTest(unittest.TestCase):
    def test_fixed_panel_roundtrip_targets_every_stable_package(self):
        from scope import assess
        item = TRACKED["panel-sidebar.preference-roundtrip"]
        self.assertEqual(item["modes"], ["stable"])
        self.assertEqual(set(item["targets"]), STABLE)
        self.assertTrue(item["required"])
        self.assertEqual([s["op"] for s in item["steps"]],
                         ["inspect_sidebar", "panel_off", "inspect_sidebar", "restart", "inspect_sidebar",
                          "panel_on", "inspect_sidebar", "restart", "inspect_sidebar"])
        for i, on in [(0, True), (2, False), (4, False), (6, True), (8, True)]:
            state = item["expect"]["trace"][i]["actual"]
            self.assertIs(state["panelEnabled"], on)
            self.assertIs(state["panel"], on)
            self.assertIs(state["tablist"], True)
        assess([], local(), local())
        with self.assertRaisesRegex(ValueError, "removed or weakened"):
            assess([], [c for c in local() if c["key"] != item["key"]], local())

    def test_fixed_panel_sequence_rejects_untrusted_substitution(self):
        from pathlib import Path
        path = TRACKED["panel-sidebar.preference-roundtrip"]["source"]
        raw = (Path(__file__).resolve().parents[2] / path).read_text(encoding="utf-8")
        for edit in (dict(steps=["inspect_sidebar"]), dict(required=False), dict(modes=["pr", "stable"]),
                     dict(automation="auto"), dict(targets=sorted(PR), exclusions={t:"unused" for t in STABLE-PR}),
                     dict(expect=dict(initial=True, disabled=0, restored_disabled=False, enabled=True,
                                      restored_enabled=True))):
            doc = yaml.safe_load(raw)
            next(row for row in doc["items"] if row["id"] == "preference-roundtrip").update(edit)
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                discover({COMMON_FILE: FILES[COMMON_FILE], path: yaml.safe_dump(doc)}, PATHS)

    def test_packaged_smoke_is_independent_of_the_firefox_ci_cohort(self):
        smoke = TRACKED["common.smoke"]
        self.assertEqual(smoke["spec"], "tools/agentic_qa/packaged-smoke.md")
        self.assertEqual(set(smoke["modes"]), {"pr", "stable"})
        self.assertEqual(set(smoke["targets"]), STABLE)
        self.assertIs(smoke["required"], True)
        self.assertEqual(smoke["automation"], "auto")
        self.assertEqual(smoke["fixture"], "fresh")
        self.assertEqual(smoke["steps"], ["startup", "navigate", "tabs"])
        self.assertEqual(smoke["expect"], {"ready": True, "loaded": True, "tab_roundtrip": True})

    def test_real_cases_and_stable_ids(self):
        cases = discover(FILES, PATHS)
        self.assertEqual({item["key"] for item in cases}, set(COMMON) | {"panel-sidebar.vertical-tabs"})
        original = cases[-1]
        moved = discover({
            COMMON_FILE: FILES[COMMON_FILE],
            "moved/_qa/layout.yaml": FILES[FEATURE],
        }, PATHS)
        self.assertEqual(moved[-1], dict(original, source="moved/_qa/layout.yaml"))

    def test_chrome_web_store_header_control_is_a_fixed_browser_vocabulary_case(self):
        path = "browser-features/modules/modules/chrome-web-store/_qa/cases.yaml"
        spec = "browser-features/modules/modules/chrome-web-store/test/DOMUtils.test.mts"
        raw = f"""
area: chrome-web-store
items:
  - id: header-control
    spec: {spec}
    purpose: Keep exactly one visible Floorp control in the visible extension-title header across a redraw.
    modes: [pr]
    targets: [linux-x64, windows-x64, macos-arm64]
    exclusions: {{}}
    required: true
    automation: browser
    fixture: fresh
    steps:
      - Create a local synthetic extension header in the running product and invoke the packaged placement helper.
      - Replace the header with equivalent markup, invoke the helper again, measure both stages and remove the fixture.
    expect:
      criterion: Exactly one visible control is a direct child of the current visible header and carries the fixture extension ID at both stages.
    observation: Record control counts, direct parentage, visibility, extension IDs and distinct contact, initial and redraw images.
    cleanup: Remove the fixture, quit the candidate and delete the disposable profile.
"""
        cases = discover({COMMON_FILE: FILES[COMMON_FILE], path: raw}, PATHS | {spec})
        item = next(row for row in cases if row["key"] == "chrome-web-store.header-control")
        self.assertEqual((item["automation"], item["fixture"], item["required"]), ("browser", "fresh", True))
        self.assertEqual(set(item["targets"]), PR)
        with self.assertRaisesRegex(ValueError, "Unknown browser case"):
            discover({COMMON_FILE: FILES[COMMON_FILE], path: raw.replace("id: header-control", "id: arbitrary")},
                     PATHS | {spec})

    def test_bad_paths_and_duplicate_ids_across_files(self):
        for path in ("../_qa/file.yaml", "a/_qa/x.yml", "a/_qa/x.yaml.txt", "a/_qa/a/b.yaml",
                     "a/_qa/_qa/b.yaml", "_qa/x.yaml", "a\\b/_qa/x.yaml"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                discover({COMMON_FILE: FILES[COMMON_FILE], path: FILES[FEATURE]}, PATHS)
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            discover({**FILES, "copy/_qa/more.yaml": FILES[FEATURE]}, PATHS)

    def test_local_cases_cannot_claim_controller_namespaces(self):
        doc = yaml.safe_load(FILES[FEATURE])
        doc["items"][0]["id"] = "interaction"
        for area in ("delta", "explore"):
            with self.subTest(area=area), self.assertRaisesRegex(ValueError, "reserved namespace"):
                discover({**FILES, FEATURE: yaml.safe_dump(dict(doc, area=area))}, PATHS)

    def test_invalid_yaml(self):
        for raw in ("---\n" + FILES[FEATURE] + "\n---\n", FILES[FEATURE] + "\narea: override",
                    FILES[FEATURE].replace("ready: true", "ready: false, ready: true"),
                    FILES[FEATURE].replace("true", "yes"),
                    FILES[FEATURE].replace("fresh", "!!str fresh"),
                    FILES[FEATURE].replace("fresh", "&anchor fresh").replace("automation: auto", "automation: *anchor"),
                    "a: " + "[" * 1000 + "]" * 1000, "x" * 65537):
            with self.subTest(raw=raw[:30]), self.assertRaises(ValueError):
                discover({**FILES, FEATURE: raw}, PATHS)

    def test_insufficient_smoke_or_update(self):
        for old, new in (("id: smoke", "id: gone"), ("required: true", "required: false"),
                         ("[pr, stable]", "[stable]"), ("fixture: previous-stable", "fixture: fresh"),
                         ("[startup, navigate, tabs]", "[startup, tabs, navigate]")):
            with self.subTest(old=old), self.assertRaises(ValueError):
                discover({COMMON_FILE: FILES[COMMON_FILE].replace(old, new)}, PATHS)
        with self.assertRaises(ValueError):
            discover({}, PATHS)

    def test_unobservable_unknown_or_inconsistent(self):
        for edits in (
            {"id": "other.area"}, {"required": 1}, {"spec": "untracked"}, {"observation": ""},
            {"cleanup": " "}, {"purpose": "x" * 1025}, {"shell": "other"}, {"automation": "semi"},
            {"steps": ["startup", "anything"]}, {"steps": ["startup", "startup"], "expect": {"ready": True}},
            {"steps": ["startup", "restore"], "expect": {"ready": True, "pref_saved": True, "session_restored": True}},
            {"expect": {"ready": True}}, {"fixture": "previous-stable"}, {"modes": ["pr", "pr"]},
            {"targets": ["linux-arm64"]}, {"modes": ["pr"]}, {"targets": ["other"]},
            {"targets": sorted(PR)}, {"exclusions": {"linux-x64": "arbitrary"}},
        ):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                discover(matrix(**edits), PATHS)
        for bad in ("false", "1"):
            with self.assertRaises(ValueError):
                discover({**FILES, FEATURE: FILES[FEATURE].replace("ready: true", "ready: " + bad)}, PATHS)

    def test_only_explicit_exclusions(self):
        exclusions = {target: "Only the PR architectures use this code path" for target in STABLE - PR}
        selected = discover(matrix(targets=sorted(PR), exclusions=exclusions), PATHS)
        self.assertEqual(selected[-1]["exclusions"], exclusions)

    def test_partial_restart_or_layout_cannot_claim_persistence(self):
        from cases import OPERATIONS
        for steps in (
            ["startup", "prefs"], ["startup", "restart"], ["startup", "prefs", "restart"],
            ["startup", "prefs", "restart", "restore", "restored-sidebar"],
            ["startup", "sidebar", "restored-sidebar"],
            ["startup", "sidebar", "prefs", "restart", "restore", "tabs"],
        ):
            expected = {key: True for step in steps for key in OPERATIONS[step]}
            with self.subTest(steps=steps), self.assertRaises(ValueError):
                discover(matrix(steps=steps, expect=expected), PATHS)

    def test_restored_sidebar_is_required_on_all_products(self):
        case = TRACKED["panel-sidebar.restored-tabs"]
        self.assertTrue(case["required"])
        self.assertEqual(set(case["targets"]), STABLE)
        self.assertEqual(set(case["modes"]), {"pr", "stable"})
        self.assertEqual(case["steps"], ["startup", "navigate", "sidebar", "tabs", "prefs",
                                        "restart", "restore", "restored-sidebar"])
        for key in ("tab_selected", "tab_order", "closed_tab_absent", "layout_restored", "tab_switch"):
            self.assertIs(case["expect"][key], True)

    def test_manual_criteria(self):
        manual = {"automation": "manual", "steps": ["Check both layouts at 200% zoom"]}
        with self.assertRaises(ValueError):
            discover(matrix(**manual), PATHS)
        with self.assertRaises(ValueError):
            discover(matrix(**manual, expect={"criterion": "No overlapping tabs in either capture"}), PATHS)

    def test_stable_agent_is_additive_and_bounded(self):
        generated = dict(discover(FILES, PATHS)[-1], key="delta.sidebar", modes=["stable"])
        generated.pop("source")
        self.assertEqual(validate_generated([generated], PATHS), [generated])
        for batch in ([dict(generated, key="common.smoke")], [generated, generated],
                      [dict(generated, key=f"delta.a{i}") for i in range(13)],
                      [dict(generated, modes=["pr", "stable"])], [dict(generated, required=False)],
                      [dict(generated, steps=["launch-anything"])]):
            with self.subTest(batch=batch[0]["key"]), self.assertRaises(ValueError):
                validate_generated(batch, PATHS)
