# SPDX-License-Identifier: MPL-2.0
"""Exercise the visual review boundary offline with synthetic browser frames."""
import asyncio
import base64
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
import zlib

import contract
from test_contract import TARGET, plan_for
import visual


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def frame(index, *, width=960, height=540, level=6, metadata=True):
    # RGB viewport with a moving selected tab, address bar and two-tone page.
    dark, light, accent = b"\x28\x30\x40", b"\xfa\xfa\xfb", bytes((index, 90, 200))
    start = (index * 7) % (width - 160)
    tabs = dark * start + accent * 160 + dark * (width - start - 160)
    bar = dark * 60 + light * (width - 120) + dark * 60
    page = accent * 180 + light * (width - 180)
    data = zlib.compress((b"\0" + tabs) * 38 + (b"\0" + bar) * 32
                         + (b"\0" + page) * (height - 70), level)
    split = len(data) // 2
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B", width, height, 8, 2, 0, 0, 0))
            + (chunk(b"tEXt", b"Comment\0private marker") if metadata else b"")
            + chunk(b"IDAT", data[:split]) + chunk(b"IDAT", data[split:]) + chunk(b"IEND", b""))


class VisualTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = plan_for()
        self.item = contract.batch(self.plan, TARGET)[0]
        self.turns = []

    def bind(self, images, *, names=None):
        build = self.plan["candidates"][TARGET]
        screens = {}
        for index, data in enumerate(images):
            name = f"view-{index:03}.png" if names is None else names[index]
            (self.root / name).write_bytes(data)
            screens[name] = contract.proof_file(self.root, name)
        row = dict(key=self.item["key"], observed=self.item["expect"], duration_ms=1234, status="pass",
                   evidence=[*screens, "action.json"], version=build["version"], build_id=build["build_id"])
        identity = contract.binding(self.plan, TARGET, self.item)
        log = dict(row, binding=contract.digest(identity), screens=screens, steps=self.item["steps"], events=[])
        (self.root / "action.json").write_bytes(contract.canonical(log))
        contract.record(self.plan, TARGET, [row], self.root)
        return row

    def review(self, mutate=None):
        async def send(instructions, data, images):
            prompt = visual.devin._prompt(instructions, data, images)
            self.turns.append(prompt)
            rows = [dict(label=label, seen="Blue selected tab above address bar", consistent=True)
                    for label in data["labels"]]
            if mutate:
                mutate(rows)
            return {"images": rows}

        def ask(*args, dialogue):
            return "offline", asyncio.run(dialogue(send))

        with patch.object(visual.devin, "ask", ask):
            return visual.review(self.plan, self.root, TARGET, self.item["expect"], native=True)[1]

    def test_toolbar_compares_shifted_pixels_and_breaks_at_changed_content(self):
        from test_vision_edge import encode
        def image(text):
            return encode(2, 3, [bytes(v for v in text for _ in range(3))]*32, [1, 2, 3, 4])
        a, b = ("pwa.readonly-address/7-" + stage + "_selection.png" for stage in ("initial", "restarted"))
        first = image(range(80))
        result = visual.address_pairs([[(a, first)], [(b, image(range(2, 60)))]])
        self.assertEqual(result[b]["toolbar"], dict(initial_xyxy=[2, 0, 60, 32],
                         restarted_xyxy=[0, 0, 58, 32], identical_columns=58, distinct_columns=58))
        changed = image([*range(2, 30), 200, *range(31, 60)])
        self.assertEqual(visual.address_pairs([[(a, first), (b, changed)]])[b]["toolbar"]["identical_columns"], 29)
        with self.assertRaisesRegex(ValueError, "Unpaired"):
            visual.address_pairs([[(b, changed)]])

    def test_fixed_frames_follow_the_bound_action_log(self):
        names = ["0-initial.png", "0-cleared.png", "0-reopened.png", "0-collapsed.png"]
        self.bind([frame(i) for i in range(len(names))], names=names)
        rows = self.review()
        self.assertEqual([r["label"].split("/")[1] for r in rows], names)

    def test_ordered_pixels_only_across_turns(self):
        self.bind(frame(i) for i in range(13))
        records = self.review()
        labels = [self.item["key"] + f"/view-{i:03}.png" for i in range(13)]
        self.assertEqual([r["label"] for r in records], labels)
        self.assertEqual([len(turn[2:]) for turn in self.turns], [12, 1])
        for offset, turn in zip((0, 12), self.turns):
            self.assertEqual(json.loads(turn[1]["text"])["untrusted_data"],
                             dict(target=TARGET, observations=self.item["expect"], labels=labels[offset:offset + 12]))
            for i, block in enumerate(turn[2:], offset):
                self.assertEqual((block["type"], block["mimeType"]), ("image", "image/png"))
                self.assertEqual(base64.b64decode(block["data"], validate=True), frame(i, metadata=False))

    def test_missing_swapped_or_reindexed_pixels(self):
        row = self.bind([frame(0), frame(1)])
        first, last = self.root / "view-000.png", self.root / "view-001.png"
        first.unlink()
        with self.assertRaisesRegex(ValueError, "Invalid evidence file"):
            self.review()
        first.write_bytes(frame(1))
        last.write_bytes(frame(0))
        with self.assertRaisesRegex(ValueError, "altered evidence"):
            self.review()
        # Refresh the manifest but leave the original action log intact.
        contract.record(self.plan, TARGET, [row], self.root)
        with self.assertRaisesRegex(ValueError, "Action log does not cover"):
            self.review()
        self.assertFalse(self.turns)

    def test_stale_attempt_and_contradictory_measurements(self):
        row = self.bind([frame(0)])
        with patch.dict(self.plan, attempt=self.plan["attempt"] + 1):
            with self.assertRaisesRegex(ValueError, "Action log does not cover"):
                self.review()
        row["observed"] = {"selected": "other tab"}
        contract.record(self.plan, TARGET, [row], self.root)
        with self.assertRaisesRegex(ValueError, "Action log is inconsistent"):
            self.review()
        self.assertFalse(self.turns)

    def test_invalid_png_even_when_bound(self):
        data = frame(0)
        for width, depth, interlace, reason in ((63, 8, 0, "dimensions"), (961, 8, 0, "scanlines"),
                                                (960, 16, 0, "format"), (960, 8, 1, "format")):
            header = struct.pack(">2I5B", width, 540, depth, 2, 0, 0, interlace)
            self.bind([data[:8] + chunk(b"IHDR", header) + data[33:]])
            with self.subTest(header=header), self.assertRaisesRegex(ValueError, reason):
                self.review()
        self.bind([data.replace(b"private marker", b"altered marker")])
        with self.assertRaisesRegex(ValueError, "Invalid screenshot chunk"):
            self.review()
        self.assertFalse(self.turns)

    def test_missing_and_excessive_review(self):
        self.bind([])
        with self.assertRaisesRegex(ValueError, "Missing images"):
            self.review()
        self.bind(frame(i, width=320, height=180) for i in range(109))
        with self.assertRaisesRegex(ValueError, "excessive visual review"):
            self.review()
        self.assertFalse(self.turns)

    def test_large_screens_move_intact_to_next_turn(self):
        images = [frame(i, width=1600, height=900, level=0) for i in range(2)]
        self.bind(images)
        records = self.review()
        self.assertEqual([len(t[2:]) for t in self.turns], [1, 1])
        self.assertEqual([r["label"] for r in records], [
            self.item["key"] + f"/view-{i:03}.png" for i in range(2)])
        self.assertEqual([base64.b64decode(t[2]["data"], validate=True) for t in self.turns],
                         [visual.pixels(data) for data in images])

    def test_measured_turns_keep_order_and_budget_without_a_single_frame_tail(self):
        frames = [(f"case-{i // 9}/{i}", b"x") for i in range(73)]
        turns = visual.image_turns(frames)
        balanced = visual.measured_turns(turns)
        self.assertEqual(len(balanced), len(turns))
        self.assertEqual([item for group in balanced for item in group], frames)
        self.assertLessEqual(max(map(len, balanced)), 11)
        self.assertEqual(len(balanced[0]), 9)
        full = bytes(8 * 1024**2)
        packed = [[("a/0", full)], frames[:12], frames[12:13]]
        bounded = visual.measured_turns(packed)
        self.assertEqual(bounded[0], packed[0])
        self.assertEqual(len(bounded), 3)
        self.assertEqual([item for group in bounded for item in group], sum(packed, []))
        self.assertTrue(all(sum(len(pic) for _, pic in group) <= len(full) for group in bounded))

    def test_whole_scenario_before_even_turns(self):
        frames = [(f"{case}/{i}", b"x") for case, n in (("a", 3), ("generated.b", 9), ("c", 8)) for i in range(n)]
        groups = visual.measured_turns(visual.image_turns(frames))
        self.assertEqual(list(map(len, groups)), [12, 8])
        self.assertEqual(sum(groups, []), frames)

    def test_panel_links_use_verified_capture_names_and_identical_pixels(self):
        entry = {"key": "generated.panel", "status": "pass", "observed": {
            "trace": [{"op": "panel_on", "actual": {"panel": True}},
                      {"op": "inspect_sidebar", "actual": {"panel": True}}],
            "captures": {"s1": "b.png", "s0": "a.png"}}}
        a, b = ("generated.panel/" + n + ".png" for n in "ab")
        pixels = frame(3)
        with patch.object(visual, "read_json", return_value=[entry]):
            links = visual.panel_links(self.root, [[(a, pixels)], [(b, pixels)]])
        self.assertEqual(links[b]["same_strip_as"], a)
        self.assertEqual(links[b]["step"], 1)
        self.assertEqual(links[a]["op"], "panel_on")
        self.assertIsNone(links[a]["same_strip_as"])

    def test_each_frame_has_only_its_own_component_measurements(self):
        trace = [{"op": "window_new", "actual": {"windows": 2}},
                 {"op": "inspect_sidebar", "actual": {"panel": True, "sidebar": False,
                  "sidebarOpen": False, "sidebarVisible": False, "panelEnabled": True}}]
        entry = {"key": "generated.panel", "status": "pass", "observed": {
            "trace": trace, "captures": {"s0": "open.png", "s1": "inspect.png"}}}
        a, b = ("generated.panel/" + n + ".png" for n in ("open", "inspect"))
        with patch.object(visual, "read_json", return_value=[entry]):
            links = visual.panel_links(self.root, [[(a, frame(1)), (b, frame(1))]])
        self.assertEqual(links[a]["measured"], {"windows": 2})
        self.assertEqual(links[b]["measured"], {
            "floorpRightIconRailVisible": True, "bookmarksSidebarVisible": False,
            "firefoxSidebarControllerOpen": False, "firefoxSidebarBoxVisible": False,
            "floorpPanelSidebarPref": True})
        self.assertEqual(links[b]["same_strip_as"], a)
        self.assertFalse(trace[1]["actual"]["sidebar"])

    def test_timeline_does_not_project_final_selection_onto_prior_captures(self):
        key = "workspaces.reopen-layout"
        values = dict(restored_labels=["QA Pair"], restored_members=["One", "Two"],
                      restored_urls=["One", "Two", "Left", "Right"], restored_split=["Left", "Right"],
                      visible_panes=["Left", "Right"], selected="Left", panes_outside_group=True)
        rows = [dict(key=key, measured=dict(stages=values))]
        a, b = key + "/13-reopened.png", key + "/13-panes.png"
        frames = visual.stage_measurements([a, b], rows)
        self.assertNotIn("selected", frames[a])
        self.assertEqual(frames[a]["restored_labels"], ["QA Pair"])
        self.assertEqual(frames[b]["selected"], "Left")
        key = "workspaces.container-history"
        rows = [dict(key=key, measured=dict(stages=dict(
            sequence=["Last", "First", "about:blank"], containers=[1]*3,
            selected=[True]*3, positions=[3, 2, 1])))]
        name = key + "/11-blank.png"
        frame = visual.stage_measurements([name], rows)[name]
        self.assertEqual((frame["position"], frame["historyEntry"], frame["pageContent"]),
                         (1, "about:blank", "empty document"))
        with self.assertRaises(KeyError):
            visual.stage_measurements([key + "/11-unbound.png"], rows)

    def test_combined_limits_and_preflight_before_acp(self):
        half = bytes(4 * 1024**2)
        full = half + half
        pictures = [("a", half), ("b", half)] + [(str(i), b"x") for i in range(13)]
        turns = visual.image_turns(iter(pictures))
        self.assertEqual(list(map(len, turns)), [2, 12, 1])
        self.assertEqual([item for turn in turns for item in turn], pictures)
        self.assertEqual(len(visual.image_turns([("ok", full)] * 9)), 9)
        self.assertEqual(len(visual.image_turns([("ok", b"x")] * 108)), 9)
        for invalid in ([], [("x", b"x")] * 109, [("x", half + b"x")] * 10,
                        [("ok", half), ("too-big", full + b"x")]):
            with patch.object(visual, "frames", return_value=iter(invalid)), \
                    patch.object(visual.devin, "ask") as ask:
                with self.assertRaisesRegex(ValueError, "Missing images|turn budget"):
                    visual.review(self.plan, self.root, TARGET, [], native=True)
                ask.assert_not_called()

    def test_generated_frames_follow_numeric_trace_order(self):
        names = [f"2-s{i}.png" for i in range(12)]
        captures = {f"s{i}": name for i, name in enumerate(names)}
        self.item.update(automation="generated", steps=[{"op": "inspect_sidebar"}] * 12,
                         expect={"captures": captures})
        self.bind((frame(i) for i in range(12)), names=names)
        self.assertEqual([r["label"] for r in self.review()],
                         [self.item["key"] + "/" + name for name in names])
        captures["s10"] = captures["s1"]
        self.bind((frame(i) for i in range(12)), names=names)
        with patch.object(visual.devin, "ask") as ask:
            with self.assertRaisesRegex(ValueError, "Incomplete generated"):
                visual.review(self.plan, self.root, TARGET, [], native=True)
            ask.assert_not_called()

    def test_reviewer_must_confirm_every_frame_in_order(self):
        self.bind([frame(0), frame(1)])
        for change in (
            lambda rows: rows.pop(),
            lambda rows: rows.reverse(),
            lambda rows: rows[1].update(label=rows[0]["label"]),
            lambda rows: rows[1].update(label="old/view-001.png"),
            lambda rows: rows[1].update(consistent=False, seen="Wrong selected tab"),
            lambda rows: rows[1].update(consistent=1),
            lambda rows: rows[1].update(seen="  okay  "),
            lambda rows: rows[1].update(seen="x" * 401),
        ):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "inconsistent visual evidence"):
                self.review(change)

    def test_rejection_identifies_frame_without_model_text(self):
        self.bind([frame(0), frame(1)])
        for change, reason in ((dict(consistent=False), "disagreement"),
                               (dict(label="untrusted"), "label"), (dict(consistent=0), "format")):
            with self.assertRaisesRegex(ValueError, reason + ", frame 2") as rejection:
                self.review(lambda rows: rows[1].update(seen="untrusted text", **change))
            self.assertNotIn("untrusted", str(rejection.exception))
        for category, index in (("untrusted", 0), ("count", -1), ("label", 108), ("format", True)):
            with self.assertRaisesRegex(ValueError, "Invalid visual diagnostic"):
                visual.devin.VisualRejection(category, index)

    def device_context(self):
        import device
        import device_delivery
        self.plan.update(mode="pr", feedback={"action": dict(key="generated.feedback", targets=[TARGET])})
        (self.root / "results.json").write_text("[]", encoding="utf8")
        case = dict(key="daylight.fixture")
        requested = self.enterContext(patch.object(device_delivery, "requested", return_value=[
            ("unrelated", dict(key="other")), (TARGET, case)]))
        self.enterContext(patch.object(device_delivery, "key", return_value="public"))
        verify = self.enterContext(patch.object(device, "verify"))
        return requested, verify, case, self.root / case["key"]

    def test_verified_device_images_in_contract_order_only(self):
        requested, verify, case, folder = self.device_context()
        names = ["contact.png", "baseline.png", "results.png"]

        def accept(*args):
            # There are no image files to open until the verifier is called.
            folder.mkdir()
            evidence = {}
            for i, name in enumerate(names):
                data = frame(i)
                (folder / name).write_bytes(data)
                evidence[name] = contract.proof_file(folder, name)
            captures = {n[:-4]: n for n in reversed(names)}
            return dict(status="pass", observed=dict(captures=captures), evidence=evidence)

        verify.side_effect = accept
        rows = self.review()
        requested.assert_called_once_with(self.plan)
        verify.assert_called_once_with(self.plan, TARGET, case, folder, "public")
        self.assertEqual([r["label"] for r in rows], [case["key"] + "/" + n for n in names])
        images = [base64.b64decode(part["data"]) for part in self.turns[0][2:]]
        self.assertEqual(images, [frame(i, metadata=False) for i in range(3)])
        self.assertTrue(all(b"private marker" not in data for data in images))

    def test_no_device_delivery_during_probe_or_stable(self):
        requested, verify, _, _ = self.device_context()
        del self.plan["feedback"]
        for mode in ("pr", "stable"):
            self.plan["mode"] = mode
            self.assertEqual(list(visual.frames(self.plan, self.root, TARGET)), [])
        requested.assert_not_called()
        verify.assert_not_called()

    def test_device_refusal_missing_and_replaced_images_never_reach_model(self):
        import device
        _, verify, _, folder = self.device_context()
        verify.side_effect = ValueError("signature refused")
        with self.assertRaisesRegex(ValueError, "signature refused"):
            self.review()
        verify.side_effect = None
        result = dict(status="pass", observed=dict(captures={}), evidence={})
        verify.return_value = result
        with self.assertRaisesRegex(ValueError, "Incomplete device"):
            self.review()
        result["observed"]["captures"] = device.CAPTURES.copy()
        result["status"] = "blocked"
        with self.assertRaisesRegex(ValueError, "Incomplete device"):
            self.review()
        result["status"] = "pass"
        folder.mkdir()
        with self.assertRaises(FileNotFoundError):
            self.review()
        file = folder / "contact.png"
        file.write_bytes(frame(0))
        result["evidence"][file.name] = contract.proof_file(folder, file.name)
        file.write_bytes(frame(1))
        with self.assertRaisesRegex(ValueError, "changed after verification"):
            self.review()
        self.assertEqual(self.turns, [])
