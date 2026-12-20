# SPDX-License-Identifier: MPL-2.0
"""Ephemeral signatures and synthetic records only. No device verdicts."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import contract
import device
from test_cases import TRACKED
from test_contract import plan_for, screenshot


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


class Device(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.signer = Path(temp.name)
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", "temporary.pem"],
                       cwd=cls.signer, check=True, timeout=10)
        pub = subprocess.check_output(["openssl", "pkey", "-in", "temporary.pem", "-pubout",
                                       "-outform", "DER"], cwd=cls.signer, timeout=10)
        cls.pin = pub[-32:].hex()

    def setUp(self):
        self.plan = plan_for()
        self.plan["cases"].extend(deepcopy(TRACKED[k]) for k in contract.DAYLIGHT)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bundle("daylight.signed-full-update", "linux-x64")

    def bundle(self, key, target):
        self.target = target
        self.item = next(i for i in self.plan["cases"] if i["key"] == key)
        self.root = Path(self.temp.name) / (key + "-" + target)
        self.root.mkdir(exist_ok=True)
        self.manifest = dict(schema=1, binding=deepcopy(contract.binding(self.plan, target, self.item)),
                             duration_ms=190, stages={}, files={}, artifacts={"77": sha(b"input")})
        for color, name in enumerate(device.CAPTURES.values()):
            self.write(name, screenshot(color))
        for name, status in contract.daylight_checks(key, target).items():
            row = dict(status=status, artifact=77, input_sha256=sha(b"input"), before=sha(b"before"),
                       after=sha(b"updated" if status == "updated-once" else b"before"))
            if key == "daylight.scheduled-delivery":
                row.update(source_head=self.plan["head"], **contract.DELIVERY_COUNTS.get(name, {}))
            if "channel" in contract.daylight_fields(key, target, name):
                channel = contract.LINUX_UPDATE_CHANNELS[name]
                launched = channel == "floorp-daylight"
                row.update(channel=channel, replacement_launched=launched, replacement_launches=int(launched),
                           profile_before=sha(b"marker"), profile_after=sha(b"marker"))
            self.log(name, row, f"Example trace {key} {target} {name}")
        self.sign()

    def write(self, name, raw):
        (self.root / name).write_bytes(raw)
        self.manifest["files"][name] = sha(raw)

    def log(self, stage, row, text):
        record = {k: v for k, v in row.items() if k != "log_sha256"}
        raw = contract.canonical(dict(stage=stage, record=record, native=text))
        self.write(stage + ".json", raw)
        self.manifest["stages"][stage] = dict(record, log_sha256=sha(raw))

    def sign(self, raw=None):
        path = self.root / "manifest.json"
        path.write_bytes(contract.canonical(self.manifest) if raw is None else raw)
        sig = subprocess.check_output(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", "temporary.pem",
                                       "-in", str(path.resolve())], cwd=self.signer, timeout=10)
        (self.root / "signature.json").write_bytes(contract.canonical(dict(signature=sig.hex())))

    def verify(self, **kwargs):
        return device.verify(self.plan, self.target, self.item, self.root, self.pin, **kwargs)

    def test_gate_requires_separate_signature_and_reads_only_the_verified_frames(self):
        import visual
        self.plan.update(candidates={self.target:self.plan["candidates"][self.target]},
                         cases=[self.item], order=[self.item["key"]],
                         feedback=dict(action=dict(key="explore.follow-up", targets=[])))
        self.manifest["binding"] = contract.binding(self.plan, self.target, self.item)
        self.sign()
        folder = Path(self.temp.name)
        (folder/"results.json").write_text("[]", encoding="ascii")
        self.root.rename(folder/self.item["key"])
        roots = {self.target:folder}
        with patch.dict(os.environ, QA_DEVICE_PUBLIC_KEY=""), self.assertRaisesRegex(ValueError, "hardware"):
            contract.inspect_results(self.plan, roots)
        with patch.dict(os.environ, QA_DEVICE_PUBLIC_KEY=self.pin):
            verified = contract.inspect_results(self.plan, roots)
            self.assertEqual([r["key"] for r in verified["results"]], [self.item["key"]])
            records = list(visual.frames(self.plan, folder, self.target))
            self.assertEqual([name for name, _ in records],
                             [self.item["key"]+"/"+name for name in device.CAPTURES.values()])
            (folder/self.item["key"]/"results.png").write_bytes(screenshot(19))
            with self.assertRaises(ValueError):
                contract.inspect_results(self.plan, roots)
            with self.assertRaises(ValueError):
                list(visual.frames(self.plan, folder, self.target))

    def test_all_tracked_platforms_and_rows(self):
        used = set()
        count = 0
        for key in contract.DAYLIGHT:
            for target in TRACKED[key]["targets"]:
                with self.subTest(key=key, target=target):
                    self.bundle(key, target)
                    row = self.verify(used=used)
                    self.assertEqual(row["observed"]["stages"], self.manifest["stages"])
                    self.assertEqual(row["observed"]["captures"], device.CAPTURES)
                    self.assertEqual(row["status"], "pass")
                    self.assertEqual(row["evidence"], {p.name: sha(p.read_bytes()) for p in self.root.iterdir()})
                    self.assertEqual(json.loads(contract.canonical(row)), row)
                    for k, value in self.manifest["binding"].items():
                        self.assertEqual(row[k], value)
                    count += 1
        self.assertEqual(count, 16)

    def test_pin_and_subprocess_isolation(self):
        with patch.dict(os.environ, {"GH_TOKEN": "synthetic-token"}), patch.object(
                device.subprocess, "run", wraps=subprocess.run) as run:
            self.verify()
        self.assertNotIn("GH_TOKEN", run.call_args.kwargs["env"])
        for pin in ("", None, self.pin.upper(), "00"*32):
            with self.subTest(pin=pin), self.assertRaises(ValueError):
                device.verify(self.plan, self.target, self.item, self.root, pin)
        with patch.object(device.shutil, "which", return_value=None), self.assertRaises(ValueError):
            self.verify()
        (self.root / "signature.json").write_text(json.dumps({"signature": "a"*128}))
        with self.assertRaises(ValueError):
            self.verify()

    def test_signed_binding_exact_including_types(self):
        for key, value in (("run", 2), ("attempt", True), ("target", "windows-x64"),
                           ("case_digest", sha(b"different")), ("plan", sha(b"old")),
                           ("candidate", dict(self.manifest["binding"]["candidate"], head="c"*40))):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.manifest["binding"][key] = value
                self.sign()
                self.verify()
            self.manifest["binding"] = deepcopy(contract.binding(self.plan, self.target, self.item))
        self.sign()
        self.item["expect"]["criterion"] += " revised"
        with self.assertRaises(ValueError):
            self.verify()

    def test_manifest_signature_and_ambiguity(self):
        self.manifest["duration_ms"] += 1
        (self.root / "manifest.json").write_bytes(contract.canonical(self.manifest))
        with self.assertRaises(ValueError):
            self.verify()
        self.sign(b'{"schema":1,' + contract.canonical(self.manifest)[1:])
        with self.assertRaises(ValueError):
            self.verify()
        self.manifest["bypass"] = True
        self.sign()
        with self.assertRaises(ValueError):
            self.verify()

    def test_missing_extra_or_changed_files(self):
        for name in ("signature.json", "manifest.json", "contact.png", "results.png",
                     "baseline.png", "x86_64.valid.json"):
            path = self.root / name
            original = path.read_bytes()
            path.unlink()
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.verify()
            path.write_bytes(original + b"x")
            with self.subTest(mutated=name), self.assertRaises(ValueError):
                self.verify()
            path.write_bytes(original)
        (self.root / "extra.json").write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.verify()

    def test_log_digests_and_native_content(self):
        first, retry = "x86_64.valid", "x86_64.retry"
        original = (self.root / (first + ".json")).read_bytes()
        self.write(first + ".json", original + b"\n")
        self.sign()
        with self.assertRaisesRegex(ValueError, "native device log"):
            self.verify()
        self.write(first + ".json", original)
        self.log(retry, self.manifest["stages"][retry], json.loads(original)["native"])
        self.sign()
        with self.assertRaisesRegex(ValueError, "Repeated native"):
            self.verify()

    def test_reject_reused_collection_and_preserve_state_on_failure(self):
        seen = set()
        self.verify(used=seen)
        previous = seen.copy()
        with self.assertRaises(ValueError):
            self.verify(used=seen)
        self.assertEqual(seen, previous)

    def test_signed_images_still_need_distinct_valid_pngs(self):
        for raw in (b"no image", (self.root / "baseline.png").read_bytes(),
                    (self.root / "contact.png").read_bytes()):
            self.write("results.png", raw)
            self.sign()
            with self.assertRaises(ValueError):
                self.verify()

    def test_signed_manifest_does_not_replace_oracles(self):
        self.manifest["artifacts"]["77"] = sha(b"other")
        self.sign()
        with self.assertRaisesRegex(ValueError, "input identity"):
            self.verify()
        self.manifest["artifacts"]["77"] = sha(b"input")
        name = "x86_64.channel_foreign"
        self.log(name, dict(self.manifest["stages"][name], replacement_launches=1), "unexpected launch")
        self.sign()
        with self.assertRaisesRegex(ValueError, "Linux Daylight"):
            self.verify()
        self.manifest["stages"].pop(name)
        self.sign()
        with self.assertRaisesRegex(ValueError, "Incomplete Daylight"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
