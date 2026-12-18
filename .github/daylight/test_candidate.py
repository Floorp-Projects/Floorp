# SPDX-License-Identifier: MPL-2.0
import json
import os
from pathlib import Path
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch

import check
import full_mar


class Candidate(unittest.TestCase):
    def test_exact_inputs(self):
        pin = check.candidate()
        for target, entry in pin["inputs"].items():
            run = dict(head_sha=pin["product_commit"], id=entry["run"])
            artifact = dict(id=entry["id"], digest=entry["digest"])
            check.verify_input(target, run, artifact)
            for delta in (dict(id=entry["id"] + 1), dict(digest="sha256:" + "0" * 64)):
                self.assertRaises(ValueError, check.verify_input, target, run, {**artifact, **delta})
            for delta in (dict(id=run["id"] + 1), dict(head_sha="0" * 40)):
                self.assertRaises(ValueError, check.verify_input, target, {**run, **delta}, artifact)
            other = "linux_tools" if target == "linux" else "linux"
            self.assertRaises(ValueError, check.verify_input, other, run, artifact)

    def test_manifest_rejection(self):
        for field, value in (("run", 1), ("digest", "wrong"), ("id", False)):
            pin = check.candidate()
            pin["inputs"]["linux_tools"][field] = value
            with patch.object(Path, "read_bytes", return_value=json.dumps(pin).encode()):
                self.assertRaises(ValueError, check.candidate)

    @patch.object(full_mar, "signed_receipts", return_value={})
    def test_distinct_revisions(self, _pins):
        with patch.dict(os.environ, GITHUB_SHA="b" * 40, SEQUENCE="0"):
            self.assertEqual(full_mar.source_revision("linux"), check.candidate()["product_commit"])
            for platform in ("windows", "mac"):
                self.assertEqual(full_mar.source_revision(platform), os.environ["GITHUB_SHA"])
            self.assertRaisesRegex(ValueError, "sequence", full_mar.pack, Path("unused"))

    @patch.object(full_mar, "signed_receipts", return_value={})
    def test_collection(self, _pins):
        pin = check.candidate()
        inputs = pin["inputs"]
        sha = "b" * 40
        responses = {}
        env = {"GITHUB_SHA": sha}
        for number, (target, (name, _)) in enumerate(full_mar.FILES.items(), 1):
            entry = inputs["linux"] if target == "linux" else {
                "run": number, "id": number, "digest": "sha256:" + str(number) * 64,
            }
            env[target.upper()] = f"{entry['id']}:{entry['digest'][7:]}"
            workflow = "daylight-candidate" if target == "linux" else "daylight-os-signing"
            rid = entry["run"]
            responses[f"runs/{rid}"] = dict(
                id=rid, repository={"id": 437505831}, head_repository={"id": 437505831},
                path=f".github/workflows/{workflow}.yml", head_branch="main",
                head_sha=pin["product_commit"] if target == "linux" else sha,
                event="workflow_dispatch", run_attempt=1, status="completed", conclusion="success",
            )
            responses[f"artifacts/{entry['id']}"] = {**entry, "name": name, "workflow_run": {"id": rid}}
            if target in full_mar.EXTRA:
                extra = inputs["linux_tools"] if target == "linux" else {"id": 42}
                item = {**extra, "name": full_mar.EXTRA[target][0]}
                responses[f"runs/{rid}/artifacts?per_page=100"] = {"artifacts": [item]}
                responses[f"artifacts/{extra['id']}"] = item

        def collect():
            with TemporaryDirectory() as tmp, patch.dict(os.environ, env), patch.object(
                full_mar, "api", side_effect=responses.__getitem__
            ), patch.object(full_mar, "extract", return_value={}) as extract:
                full_mar.collect(Path(tmp))
                self.assertEqual(extract.call_count, 5)

        collect()
        import hashlib
        pin_hash = hashlib.sha256(Path(__file__).with_name("candidate.json").read_bytes()).hexdigest()
        receipts = {"candidate_sha256": pin_hash}
        for platform, rid in (("windows", 2), ("mac", 3)):
            receipts[platform] = dict(id=rid, head_sha=sha, installer=dict(
                id=rid, digest=responses[f"artifacts/{rid}"]["digest"]))
        tree = dict(id=42, digest="sha256:" + "e" * 64)
        responses["artifacts/42"].update(tree)
        receipts["mac"]["companion"] = tree
        with patch.object(full_mar, "signed_receipts", return_value=receipts), patch.object(
            full_mar, "signing_blobs", return_value={"helper": ("100644", "c" * 40)}
        ):
            collect()
            for platform, role in (("windows", "installer"), ("mac", "installer"), ("mac", "companion")):
                record = receipts[platform]
                for obj, change in ((record, dict(id=77)), (record[role], dict(id=78)),
                                    (record[role], dict(digest="sha256:" + "a" * 64))):
                    with self.subTest(platform=platform, role=role, change=change), patch.dict(obj, change):
                        self.assertRaises(ValueError, collect)
        for key, field in ((f"artifacts/{inputs['linux_tools']['id']}", "digest"),
                           ("runs/2", "head_sha"), ("runs/3", "head_sha")):
            with patch.dict(responses[key], {field: "0" * 40}):
                self.assertRaises(ValueError, collect)

    def test_signed_receipts(self):
        import hashlib
        pin = Path(__file__).with_name("candidate.json")
        file = {"id": 71, "digest": "sha256:" + "c" * 64}
        tree = {"id": 72, "digest": "sha256:" + "d" * 64}
        run = {"id": 73, "head_sha": "e" * 40}
        record = {"candidate_sha256": hashlib.sha256(pin.read_bytes()).hexdigest(),
                  "mac": {**run, "installer": file, "companion": tree}}
        with patch.object(full_mar, "signed_receipts", return_value=record), patch.dict(
            os.environ, GITHUB_SHA="b" * 40
        ), patch.object(full_mar, "signing_blobs", return_value={"file": "same"}):
            for mode, blob in (("100755", "a" * 40), ("100644", "b" * 40)):
                pair = [{"file": ("100644", "a" * 40)}, {"file": (mode, blob)}]
                with patch.object(full_mar, "signing_blobs", side_effect=pair):
                    self.assertRaises(ValueError, full_mar.source_revision, "mac")
            self.assertRaises(ValueError, full_mar.source_revision, "windows")
            self.assertEqual(full_mar.source_revision("mac"), run["head_sha"])
            full_mar.verify_signed("mac", run, file, "installer")
            full_mar.verify_signed("mac", run, tree, "companion")
            for artifact in [tree, {**file, "id": 72}, {**file, "digest": tree["digest"]}]:
                self.assertRaises(ValueError, full_mar.verify_signed, "mac", run, artifact, "installer")
            for change in (dict(id=74), dict(head_sha="a" * 40)):
                self.assertRaises(ValueError, full_mar.verify_signed, "mac", {**run, **change}, file, "installer")
            with patch.dict(record, candidate_sha256="0" * 64):
                self.assertRaises(ValueError, full_mar.source_revision, "mac")

    def test_signing_tree_is_complete(self):
        rows = [{"type": "blob", "path": name, "sha": "c" * 40, "mode": "100644"}
                for name in full_mar.SIGNING_FILES]
        for index, (truncated, tree) in enumerate(((True, rows), (False, rows[1:]), (False, rows))):
            with patch("subprocess.check_output", return_value=json.dumps(dict(truncated=truncated, tree=tree))):
                sha = str(index) * 40
                if index < 2:
                    self.assertRaises(ValueError, full_mar.signing_blobs, sha)
                else:
                    self.assertEqual(full_mar.signing_blobs(sha), {
                        name: ("100644", "c" * 40) for name in full_mar.SIGNING_FILES
                    })
        full_mar.signing_blobs.cache_clear()

    def test_partial_receipts_never_fall_back(self):
        with patch.object(Path, "exists", return_value=True), patch.object(
            Path, "read_bytes", return_value=b'{"mac": {}}'
        ):
            self.assertRaises(ValueError, full_mar.source_revision, "windows")

    def test_reviewed_signer_pair(self):
        pins = full_mar.signed_receipts()
        if not pins:
            return
        ids = set()
        with patch.object(full_mar, "signing_blobs", return_value={}), patch.dict(
            os.environ, GITHUB_SHA="b" * 40
        ):
            for platform in ("mac", "windows"):
                entry = pins[platform]
                roles = {"installer", "companion"} if platform == "mac" else {"installer"}
                self.assertEqual(set(entry), roles | {"head_sha", "id"})
                for role in roles:
                    file = entry[role]
                    self.assertRegex(file["digest"], r"^sha256:[a-f0-9]{64}$")
                    self.assertIs(type(file["id"]), int)
                    self.assertGreater(file["id"], 0)
                    self.assertNotIn(file["id"], ids)
                    ids.add(file["id"])
                    full_mar.verify_signed(platform, entry, file, role)
