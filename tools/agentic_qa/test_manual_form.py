# SPDX-License-Identifier: MPL-2.0
"""Synthetic worksheets only. No product execution or GitHub calls."""
import base64
import json
from pathlib import Path
import random
import struct
import tempfile
import unittest
import zlib

import contract as qa
from manual_form import image_budget, prepare, worksheet
from test_cases import TRACKED
from test_contract import TARGET, manual_identity, plan_for, screenshot


def crop(seed, size):
    """Synthetic 320x96 RGB crop. Pad to exact boundaries with a PNG text chunk."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">2I5B", 320, 96, 8, 2, 0, 0, 0)
    rng = random.Random(seed)
    pixels = b"".join(b"\0" + (rng.randbytes(960) if y < (size - 600) // 960
                               else bytes([seed, 100, y // 24]) * 320) for y in range(96))
    body = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels))
    end = chunk(b"IEND", b"")
    label = b"Description\0"
    padding = size - len(body) - len(end) - 12 - len(label)
    assert 0 <= padding < 1800
    return body + chunk(b"tEXt", label + b"x" * padding) + end


class ManualFormTest(unittest.TestCase):
    def test_matrix(self):
        for mode, total in [("pr", 38), ("stable", 40)]:
            plan = plan_for(mode)
            count = 0
            for item in TRACKED.values():
                if mode not in item["modes"] or item["automation"] != "manual":
                    continue
                for target in set(item["targets"]) & plan["candidates"].keys():
                    form = worksheet(plan, target, item)
                    self.assertIsNone(form["status"])
                    self.assertIsNone(form["measured"]["criterion"])
                    self.assertEqual("previous_running" in form, item["fixture"] == "previous-stable")
                    count += 1
            self.assertGreaterEqual(count, total)
            with self.assertRaises(ValueError):
                worksheet(plan, TARGET, TRACKED["common.smoke"])

    def test_linux_update_witness_fields(self):
        key = "daylight.signed-full-update"
        for platform, count in (("linux-x64", 11), ("windows-x64", 9), ("macos-arm64", 18)):
            stages = worksheet(plan_for(), platform, TRACKED[key])["stages"]
            self.assertEqual(len(stages), count)
            for name, fields in stages.items():
                extended = platform == "linux-x64" and name in qa.LINUX_UPDATE_CHANNELS
                for field in ("channel", "profile_before", "profile_after",
                              "replacement_launched", "replacement_launches"):
                    self.assertEqual(field in fields, extended)
                self.assertTrue(all(value is None for value in fields.values()))

    def test_history_stages_and_image_slots_do_not_overlap(self):
        key = "workspaces.reopen-recent-backup"
        self.assertNotIn(key, qa.CHECKPOINTS)
        item = TRACKED[key]
        form = worksheet(plan_for(), TARGET, item)
        self.assertEqual(form["stages"], dict.fromkeys(qa.REOPEN_STAGES))
        self.assertEqual([form["screenshot"], form["history"]["back"], form["history"]["forward"]],
                         ["contact.png", "back.png", "forward.png"])
        key = "workspaces.upgrade-workspace-backup"
        form = worksheet(plan_for("stable"), TARGET, TRACKED[key])
        self.assertEqual(form["stages"], dict.fromkeys(qa.CHECKPOINTS[key]))
        self.assertEqual(set(form["views"]), set(qa.CHECKPOINT_VIEWS[key].split()))
        self.assertIn("history", form)

    def test_reopen_layout_rejects_lost_membership_even_with_all_urls(self):
        item = TRACKED["workspaces.reopen-layout"]
        stages = dict(
            group=["One", "Two"], split=["Left", "Right"], source_label="QA Pair",
            cleared=["Settings"], restored_labels=["QA Pair"], restored_members=["One", "Two"],
            restored_split=["Left", "Right"], restored_urls=["One", "Two", "Left", "Right"],
            collapsed=["Settings", "Left", "Right"], hidden=["One", "Two"],
            expanded_count=5, expanded_label="QA Pair", expanded_members=["One", "Two"],
            expanded_tabs=["Settings", "One", "Two", "Left", "Right"],
            selected="Left", visible_panes=["Left", "Right"], panes_outside_group=True,
        )
        for mode in ("pr", "stable"):
            plan = plan_for(mode)
            plan["cases"].append(item)
            plan["order"].append(item["key"])
            plan["audit"]["digest"] = qa.digest(plan["cases"])
            qa.check_plan(plan, qa.digest(plan), plan["run"], plan["attempt"])
            form = worksheet(plan, TARGET, item)
            self.assertEqual(set(form["views"]), set("initial cleared reopened collapsed expanded panes".split()))
            self.assertTrue(all(value is None for value in form["stages"].values()))
            form.update(manual_identity(plan, item), status="pass", measured=item["expect"],
                        observed="Synthetic group and split transitions")
            with tempfile.TemporaryDirectory() as temp:
                path = Path(temp) / "form.json"
                for index, name in enumerate([form["screenshot"], *form["views"].values()]):
                    (path.parent / name).write_bytes(screenshot(index))

                def draft(**changes):
                    path.write_bytes(qa.canonical(dict(form, stages=stages | changes)))
                    return prepare(plan, TARGET, item, path)

                comment = dict(id=1, user=dict(id=2, type="User"), commit_id=plan["head"],
                               created_at="t", updated_at="t", body=draft())
                result = qa.manual_confirmations(plan, {form["binding"]: item}, [comment], {2})
                self.assertEqual(result[0]["stages"], stages)
                for change in (dict(restored_labels=["Other"]), dict(restored_members=[]),
                               dict(restored_members=["One", "Two", "Left"]), dict(restored_split=[]),
                               dict(collapsed=["Settings", "Left"]), dict(hidden=["Two"]),
                               dict(expanded_label="Renamed"), dict(expanded_members=["Two", "One"]),
                               dict(expanded_tabs=["Settings", "Two", "One", "Left", "Right"]),
                               dict(visible_panes=["Right", "Left"]), dict(panes_outside_group=False),
                               dict(restored_urls=["One", "One", "Left", "Right"])):
                    with self.subTest(mode=mode, change=change), self.assertRaises(ValueError):
                        draft(**change)
                # Independently calculate a seven-PNG draft exactly at GitHub's
                # limit, including the prefix, escaped Unicode and every field.
                form["observed"] = 'Synthetic "チェック" 🧪\nAll tabs visible'
                empty = dict(form, stages=stages, screenshot="", views=dict.fromkeys(form["views"], ""))
                room = 65535 - len(b"floorp-qa-v1\n") - len(qa.canonical(empty))
                form["observed"] += "." * (room % 4)
                names = [form["screenshot"], *form["views"].values()]
                images, blocks = image_budget(worksheet(plan, TARGET, item), dict(form, stages=stages))
                self.assertEqual(set(images), set(names))
                self.assertEqual(blocks, room // 4)
                # Different sizes exercise lending and per-file base64 rounding.
                lengths = [6001, 6002, 6003, 6100, 6200, 6300]
                lengths.append(3 * (blocks - sum((n + 2) // 3 for n in lengths)))
                originals = [crop(i, n) for i, n in enumerate(lengths)]
                for name, png in zip(names, originals, strict=True):
                    (path.parent / name).write_bytes(png)
                comment["body"] = draft()
                self.assertEqual(len(comment["body"].encode("ascii")), 65535)
                raw = json.loads(comment["body"].split("\n")[1])
                screens = [raw["screenshot"], *(raw["views"][name] for name in form["views"])]
                self.assertEqual([base64.b64decode(v, validate=True) for v in screens], originals)
                result = qa.manual_confirmations(plan, {form["binding"]: item}, [comment], {2})
                self.assertEqual(result[0]["observed"], form["observed"])
                self.assertEqual(result[0]["stages"], stages)
                form["observed"] += "!"
                with self.assertRaisesRegex(ValueError, "PNG budget exceeded by 4"):
                    draft()
                form["observed"] = form["observed"][:-1]
                (path.parent / names[-1]).write_bytes(crop(6, lengths[-1] + 1))
                with self.assertRaisesRegex(ValueError, f"view-panes.png={lengths[-1]+1}/{lengths[-1]}"):
                    draft()
                (path.parent / names[-1]).write_bytes(crop(6, 49152))
                with self.assertRaisesRegex(ValueError, "PNG budget exceeded"):
                    draft()
                (path.parent / form["views"]["panes"]).unlink()
                with self.assertRaises(ValueError):
                    draft()

    def test_local_draft_round_trip(self):
        plan = plan_for()
        item = TRACKED["common.two-window-restart"]
        plan["cases"].append(item)
        plan["order"].append(item["key"])
        plan["audit"]["digest"] = qa.digest(plan["cases"])
        qa.check_plan(plan, qa.digest(plan), plan["run"], plan["attempt"])
        form = worksheet(plan, TARGET, item)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "form.json"

            def draft(**edits):
                path.write_bytes(qa.canonical(dict(form, **edits)))
                return prepare(plan, TARGET, item, path)

            for index, name in enumerate([form["screenshot"], *form["views"].values()]):
                (path.parent / name).write_bytes(screenshot(index))
            with self.assertRaises(ValueError):
                draft()
            form.update(manual_identity(plan, item), status="pass", observed="Synthetic window check",
                        measured=item["expect"], stages=qa.CHECKPOINTS[item["key"]])
            comment = dict(id=1, user=dict(id=2, type="User"), commit_id=plan["head"],
                           created_at="t", updated_at="t", body=draft())
            proof = form["binding"]
            result = qa.manual_confirmations(plan, {proof: item}, [comment], {2})
            self.assertEqual(result[0]["binding"], proof)
            for edits in [dict(status="fail"), dict(binding="a"*64), dict(screenshot="../private.png"),
                          dict(stages={}), dict(measured={}), dict(running=dict(form["running"], sha256="0"*64))]:
                with self.assertRaises(ValueError):
                    draft(**edits)
            (path.parent / form["screenshot"]).write_bytes(screenshot(1))
            with self.assertRaisesRegex(ValueError, "Repeated checkpoint"):
                draft()
