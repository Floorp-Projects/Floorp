# SPDX-License-Identifier: MPL-2.0
"""Offline report binding tests. The model and its downloads are never started."""
from copy import deepcopy
import asyncio
import hashlib
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import Mock, call, patch
import zlib

import contract
import vision_edge
import vision_report as report
import visual


def screenshot(mark):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = bytearray((b"\0" + b"\xff" * 192) * 100)
    if mark:
        for y in (30, 50, 70):
            for offset in range(5):
                rows[193 * (y + offset) + 180] = 0
    pixels = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B", 192, 100, 8, 0, 0, 0, 0))
              + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
    contract.png(pixels)
    return pixels


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.target = "linux-x64"
        self.root = self.base / self.target
        self.root.mkdir()
        self.key = "generated.sample"
        self.plan = {"probe": {"key": self.key, "automation": "generated", "targets": [self.target]},
                     "run": 123}
        self.trace = [{"op": "panel_on", "actual": {"panel": True}},
                      {"op": "panel_off", "actual": {"panel": False}},
                      {"op": "window_new", "actual": {"windows": 2}}]
        self.results = [{"key": self.key, "status": "pass", "observed": {
            "captures": {"s0": "0.png", "s1": "1.png", "s2": "2.png"}, "trace": self.trace}}]
        (self.root / "results.json").write_bytes(contract.canonical(self.results))
        mark, blank = screenshot(True), screenshot(False)
        self.frames = [(self.key + "/" + str(i) + ".png", data)
                       for i, data in enumerate((mark, blank, blank))]
        self.turns = [self.frames[:2], self.frames[2:]]
        self.answers = ["A small dark mark is visible.", "One dark mark.", "A white page is visible.",
                        "EMPTY.", "The page is still white."]
        self.engine = Mock()
        self.engine.inspect.side_effect = self.answers
        self.report = report.describe(self.engine, self.plan, self.target, self.root, self.turns)

    def validate(self, data):
        return report.validate(data, self.plan, self.target, self.root, self.turns)

    def test_full_frames_and_supplemental_edges_in_exact_order(self):
        expected = []
        for i, (_, pixels) in enumerate(self.frames):
            expected.append(call(pixels, report.FULL))
            if i < 2:
                expected.append(call(vision_edge.strip(pixels, 40), report.EDGE))
        self.assertEqual(self.engine.inspect.call_args_list, expected)
        rows = self.validate(self.report)
        self.assertEqual([row["label"] for row in rows], [name for name, _ in self.frames])
        self.assertEqual([row["sha256"] for row in rows],
                         [hashlib.sha256(data).hexdigest() for _, data in self.frames])
        self.assertIs(rows[0]["uniform"], False)
        self.assertIs(rows[1]["uniform"], True)
        self.assertEqual(set(rows[2]), {"label", "sha256", "screen"})

    def test_mixed_verification_has_no_model_call_for_machine_only_capture(self):
        import verification
        self.plan["probe"]["steps"] = [dict(op=s["op"], expect=s["actual"]) for s in self.trace]
        engine = Mock()
        engine.inspect.side_effect = self.answers[:4]
        scoped = report.describe(engine, self.plan, self.target, self.root, self.turns)
        self.assertEqual(engine.inspect.call_count, 4)  # two screens and two panel crops
        engine.read_text.assert_not_called()
        records = self.validate(scoped)
        self.assertEqual(set(records[2]), {"label", "sha256", "task"})
        self.assertIsNone(records[2]["task"])
        judgments = [dict(label=r["label"], seen="Clear control", consistent=True,
                          pixels=r, model=report.MODEL) for r in records[:2]] + [records[2]]
        with patch.object(visual, "frames", side_effect=lambda *args: iter(self.frames)):
            def verify(rows):
                return verification.verify_reviews(self.plan, self.root, self.target, rows)
            self.assertEqual(verify(judgments), 2)
            for wrong in (judgments[:2], judgments[::-1],
                          [dict(judgments[0], consistent=False), *judgments[1:]],
                          [*judgments[:2], dict(judgments[2], sha256="0" * 64)],
                          [dict(judgments[0], pixels=records[1]), *judgments[1:]],
                          [dict(judgments[0], label="other"), *judgments[1:]]):
                with self.assertRaises(ValueError):
                    verify(wrong)
        missing = deepcopy(scoped)
        missing["frames"][0] = dict(label=records[0]["label"], sha256=records[0]["sha256"], task=None)
        with self.assertRaises(ValueError):
            self.validate(missing)

    def test_no_qualitative_requirement_uses_no_model_or_fictitious_session(self):
        self.plan["probe"].update(automation="auto", steps=["startup", "navigate"])
        self.results[0]["observed"] = {"ready": True, "loaded": True}
        (self.root / "results.json").write_bytes(contract.canonical(self.results))
        scoped = report.describe(None, self.plan, self.target, self.root, self.turns)
        path = self.base / "results" / self.target
        path.parent.mkdir()
        self.root.rename(path)
        folder = self.base / "vision"
        folder.mkdir()
        (folder / (self.target + ".json")).write_bytes(contract.canonical(scoped))
        with patch.object(visual, "frames", return_value=iter(self.frames)), patch.object(visual.devin, "ask") as ask:
            session, rows = visual.review(self.plan, path, self.target, [])
            self.assertIsNone(session)
            self.assertEqual(rows, scoped["frames"])
            ask.assert_not_called()

    def test_vertical_region_binding(self):
        from test_vision_edge import encode
        image = encode(2, 3, [bytes(300*3)]*53, [1])
        self.engine.read_text.side_effect = ["a\nb", "address", "page"]
        records = report.region_readings(self.engine, image)
        self.assertEqual([r["text"] for r in records], ["a b", "address", "page"])
        report.check_regions(records, image)
        self.engine.read_text.side_effect = ["tabs", "content"]
        strip = report.region_readings(self.engine, image, horizontal=True)
        self.assertEqual(strip[0]["xyxy"], [0, 0, 300, 52])
        report.check_regions(strip, image, horizontal=True)
        with self.assertRaises(ValueError):
            report.check_regions(records, image, horizontal=True)
        for invalid in (None, [], records[::-1], [records[0]]*3,
                        [dict(records[0], text="private\0"), *records[1:]]):
            with self.assertRaises(ValueError):
                report.check_regions(invalid, image)
        with self.assertRaises(ValueError):
            report.check_regions(records, encode(2, 3, [b"\xff"*(300*3)]*53, [1]))

    def test_fixed_frames_require_separate_bounded_text_readings(self):
        self.plan["probe"]["automation"] = "auto"
        self.engine.inspect.side_effect = None
        self.engine.inspect.return_value = "Browser with page heading"
        self.engine.read_text.side_effect = ["First\n\nLast", "", "X" * 1201 + " Reset"]
        data = report.describe(self.engine, self.plan, self.target, self.root, self.turns)
        self.assertEqual([r["ocr"] for r in self.validate(data)],
                         ["First Last", "", "X"*395 + " ... " + "X"*794 + " Reset"])
        self.assertEqual(self.engine.read_text.call_args_list, [call(img) for _, img in self.frames])
        for invalid in (None, 1, "X" * 1201, "bad\0text"):
            data["frames"][0]["ocr"] = invalid
            with self.assertRaises(ValueError):
                self.validate(data)
        del data["frames"][0]["ocr"]
        with self.assertRaises(ValueError):
            self.validate(data)

    def test_wrong_binding_or_changed_pixels(self):
        for field, value in (("plan", contract.digest(dict(self.plan, run=124))),
                             ("target", "windows-x64"), ("model", "unverified")):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.validate(dict(self.report, **{field: value}))
        self.turns[1][0] = (self.frames[2][0], self.frames[0][1])
        with self.assertRaises(ValueError):
            self.validate(self.report)

    def test_missing_extra_reordered_or_repeated_frames(self):
        a, b, c = self.report["frames"]
        for order in ([], [a, b], [a, b, c, a], [b, a, c], [a, b, b]):
            with self.assertRaises(ValueError):
                self.validate(dict(self.report, frames=order))
        # A non-panel frame has no edge fields. Substitution must fail closed
        # even when the two screenshots are byte-identical.
        with self.assertRaises(ValueError):
            self.validate(dict(self.report, frames=[a, c, b]))
        with self.assertRaises(ValueError):
            report.validate(dict(self.report, frames=[]), self.plan, self.target, self.root, [])

    def test_explicit_absence_cannot_support_a_visible_panel(self):
        frame = deepcopy(self.report)
        answer = "There are no visible shapes in the image."
        frame["frames"][1]["right"] = answer
        self.validate(frame)
        frame["frames"][1]["right"] = answer + " A star is visible."
        with self.assertRaises(ValueError):
            self.validate(frame)
        frame["frames"][0]["right"] = answer
        frame["frames"][1]["right"] = "EMPTY"
        with self.assertRaises(ValueError):
            self.validate(frame)

    def test_unknown_observations_missing_fields_and_contradictions(self):
        for i, change in ((0, {"right": "EMPTY!"}), (0, {"bands": 1}),
                          (0, {"right": "There are no icons visible in the image."}), (1, {"right": "Star icon"}),
                          (0, {"uniform": 0}), (1, {"uniform": False}), (2, {"right": "EMPTY"}),
                          (0, {"screen": "UNKNOWN."}), (1, {"screen": "short"}),
                          (2, {"screen": "invalid\x00text"}), (2, {"screen": "x" * 801})):
            data = deepcopy(self.report)
            data["frames"][i].update(change)
            with self.subTest(i=i, field=list(change)), self.assertRaises(ValueError):
                self.validate(data)
        data = deepcopy(self.report)
        del data["frames"][0]["screen"]
        with self.assertRaises(ValueError):
            self.validate(data)
        self.trace[1]["actual"]["panel"] = True
        (self.root / "results.json").write_bytes(contract.canonical(self.results))
        with self.assertRaises(ValueError):
            self.validate(self.report)

    def test_generate_rejects_credentials_before_starting_engine(self):
        for key in ("GH_TOKEN", "GITHUB_TOKEN", "WINDSURF_API_KEY"):
            destination = self.base / "report"
            with self.subTest(key=key), patch.dict(os.environ, {key: "synthetic"}, clear=True), \
                    patch("vision_runtime.Engine") as engine, self.assertRaisesRegex(ValueError, "uncredentialed"):
                report.generate(self.plan, self.base, destination)
            engine.assert_not_called()
            self.assertFalse(destination.exists())

    def test_generate_validates_before_writing_canonical_file(self):
        with patch.dict(os.environ, {}, clear=True), patch("vision_runtime.Engine") as engine, \
                patch.object(visual, "frames", return_value=self.frames):
            reader = engine.return_value.__enter__.return_value
            reader.inspect.side_effect = self.answers
            report.generate(self.plan, self.base, self.base / "good")
            name = self.target + ".json"
            self.assertEqual((self.base / "good" / name).read_bytes(), contract.canonical(self.report))
            reader.inspect.side_effect = [self.answers[0], "EMPTY", *self.answers[2:]]
            with self.assertRaises(ValueError):
                report.generate(self.plan, self.base, self.base / "bad")
            self.assertFalse((self.base / "bad" / name).exists())

    def test_capture_operations_are_case_and_stage_specific(self):
        op = visual.capture_context
        for key in ("common.two-window-restart", "pwa.confirm-removal",
                    "pwa.readonly-address", "pwa.reset-deleted-container"):
            self.assertIn("popup", op(key + "/12-contact.png"))
            self.assertIsNone(op(key + "/12-initial.png"))
        self.assertIn("separate popup", op("workspaces.archive-history/10-contact.png"))
        self.assertIn("sample 4 ", op("workspaces.archive-history/10-second_back.png"))
        self.assertIn("archive entry", op("workspaces.archive-history/10-removed.png"))
        self.assertIsNone(op("workspaces.archive-history/10-never.png"))
        self.assertIn("backup confirmation", op("workspaces.reopen-layout/2-contact.png"))
        self.assertIn("address", op("workspaces.container-history/9-contact.png"))
        self.assertIn("vertical tabs", op("panel-sidebar.vertical-tabs/5-4.png"))
        self.assertIn("part of the address", op("pwa.readonly-address/8-initial_selection.png"))
        self.assertIn("textarea", op("pwa.readonly-address/8-restarted_paste.png"))
        self.assertIn("uninstallation", op("pwa.cancel-removal/6-prompt.png"))
        self.assertIsNone(op("generated.example/0-contact.png"))
        self.assertIsNone(op("pwa.confirm-removal/7-not-contact.png"))

    def test_protected_review_requires_verified_sidecar_and_independent_agreement(self):
        root = self.base / "results" / self.target
        root.parent.mkdir()
        self.root.rename(root)
        observations = [{"target": self.target, "key": self.key, "measured": {"trace": self.trace}}]
        calls = []

        async def send(instructions, data, images):
            self.assertEqual(images, ())
            self.assertEqual(data["pixel_observations"], self.report["frames"])
            self.assertEqual(data["capture_operations"], {})
            self.assertEqual(data["panel_links"][data["labels"][1]]["op"], "panel_off")
            self.assertEqual(data["observations"], [])
            frames = [data["panel_links"][label] for label in data["labels"]]
            self.assertEqual([f["op"] for f in frames], [step["op"] for step in self.trace])
            self.assertEqual([f["measured"] for f in frames], [
                {"floorpRightIconRailVisible": True}, {"floorpRightIconRailVisible": False},
                {"windows": 2}])
            self.assertEqual(set(data["dark_marks"]), set(data["labels"]))
            self.assertIn("dark_marks", instructions)
            calls.append(data)
            return {"images": [dict(label=name, seen="White page with browser controls",
                                    consistent=agree) for name in data["labels"]]}

        def ask(*args, dialogue):
            return "independent", asyncio.run(dialogue(send))

        def review():
            return visual.review(self.plan, root, self.target, observations + [dict(key="other.case")])

        with patch.object(visual.devin, "ask", ask), patch.object(visual, "frames", return_value=self.frames):
            with self.assertRaises(ValueError):
                review()
            path = self.base / "vision" / (self.target + ".json")
            path.parent.mkdir()
            path.write_bytes(contract.canonical(dict(self.report, plan="0" * 64)))
            with self.assertRaises(ValueError):
                review()
            self.assertFalse(calls)
            path.write_bytes(contract.canonical(self.report))
            agree = False
            with self.assertRaisesRegex(ValueError, "inconsistent"):
                review()
            agree = True
            session, rows = review()
            self.assertEqual(session, "independent")
            self.assertEqual([r["pixels"] for r in rows], self.report["frames"])

    def test_fetch_exact_protected_matrix_receipts(self):
        import zipfile
        plan = dict(self.plan, feedback={}, candidates={self.target: {}})
        receipt = {self.target: "123:" + "a" * 64, "macos-x64": ""}
        folder = self.base / "output"

        def archive(endpoint, path, sha, limit):
            self.assertEqual((endpoint, sha), ("actions/artifacts/123/zip", "a" * 64))
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr(self.target + ".json", contract.canonical(self.report))

        with patch("transport.download", side_effect=archive) as download:
            for i, invalid in enumerate(({}, {self.target: "123"}, {**receipt, "extra": "unexpected"})):
                with self.assertRaises(ValueError):
                    report.fetch(plan, self.base / ("bad" + str(i)), invalid)
            download.assert_not_called()
            report.fetch(plan, folder, receipt)
            download.assert_called_once()
        self.assertEqual(contract.read_json(folder / (self.target + ".json")), self.report)
