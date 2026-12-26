# SPDX-License-Identifier: MPL-2.0
"""Prove a missing, wrong-head or reused lab receipt cannot satisfy a case."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from contract import binding, digest
import device_delivery as lab


class Delivery(unittest.TestCase):
    def setUp(self):
        self.item = dict(key="daylight.update-route", automation="device",
                         required=True, expect={}, targets=["linux-x64"])
        self.plan = dict(mode="pr", candidates={"linux-x64": {}}, base="b"*40, head="a"*40,
                         run=123, attempt=1, cases=[self.item],
                         feedback={"action": dict(key="explore", automation="generated", targets=[])})
        identifier = digest(binding(self.plan, "linux-x64", self.item))
        self.row = dict(id=5, name="qa-device-" + identifier, digest="sha256:"+"1"*64,
                        workflow_run=dict(id=456, head_sha="b"*40, head_branch="main"),
                        expired=False, size_in_bytes=3)
        self.api = self.enterContext(patch.object(lab, "github_api",
            return_value=dict(total_count=1, artifacts=[self.row])))
        self.enterContext(patch.dict(os.environ, QA_DEVICE_PUBLIC_KEY="a"*64))

    def test_lab_is_separate_and_the_probe_never_requests_hardware(self):
        for plan in [dict(self.plan, mode="pr-trial"), dict(self.plan, mode="stable"),
                     {k:v for k,v in self.plan.items() if k != "feedback"}]:
            self.assertEqual(lab.collect(plan), {})
        with patch.dict(os.environ, QA_DEVICE_PUBLIC_KEY=""), self.assertRaisesRegex(ValueError, "hardware"):
            lab.collect(self.plan)
        self.api.assert_not_called()
        with tempfile.TemporaryDirectory() as root, patch.object(lab, "unpack") as unpack, patch.object(
                lab, "download", side_effect=lambda endpoint, path, *_: path.write_bytes(b"zip")):
            results = lab.collect(self.plan, {"linux-x64": Path(root)})
            self.assertEqual(list(results), ["linux-x64/daylight.update-route"])
            self.assertEqual(results, lab.collect(self.plan))
            self.assertEqual(unpack.call_args.args[1], Path(root)/self.item["key"])

    def test_wrong_source_or_binding_fails(self):
        for changes in [dict(expired=True), dict(digest="bad"), dict(name="spoof"),
                        dict(workflow_run=dict(self.row["workflow_run"], id=123)),
                        dict(workflow_run=dict(self.row["workflow_run"], head_sha="a"*40))]:
            with patch.dict(self.row, changes), self.assertRaises(ValueError):
                lab.collect(self.plan)
        with self.assertRaises(ValueError):
            lab.collect(dict(self.plan, attempt=2))
        for count in [0,2]:
            self.api.return_value = dict(total_count=count, artifacts=[self.row]*count)
            with self.assertRaisesRegex(ValueError, "ambiguous"):
                lab.collect(self.plan)
