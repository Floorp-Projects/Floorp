# SPDX-License-Identifier: MPL-2.0
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import mira_audit as audit

HEAD = "a" * 40
BASE = "b" * 40
CHANGE = dict(filename="ui.ts", status="modified", additions=1, deletions=1,
              patch="@@ -1 +1 @@\n-old\n+new")
CHANGES = [CHANGE]


class Receipt(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))

        def run(*args):
            return subprocess.check_output(["openssl", *args], cwd=root)

        run("genpkey", "-algorithm", "ED25519", "-out", "private")
        self.enterContext(patch.object(audit, "PUBLIC", run("pkey", "-in", "private", "-pubout").decode()))
        body = audit.header(9, BASE, HEAD, CHANGES, "Passed") + "<pre>Coverage checked</pre>"
        (root / "message").write_bytes(body.encode())
        sig = run("pkeyutl", "-sign", "-inkey", "private", "-rawin", "-in", "message")
        self.row = dict(id=42, user=dict(login="floorp-review[bot]", type="Bot", id=369911452),
                        state="COMMENTED", commit_id=HEAD, body=body + audit.MARK + sig.hex() + " -->")

    def test_delivery_deduplication_binds_revision_scope_and_signed_verdict(self):
        def matched(row):
            return audit.receipt_verdict(row, 9, BASE, HEAD, CHANGES)
        self.assertEqual(matched(self.row), "Passed")
        with patch.object(audit, "POLICY", audit.POLICY + "revision"):
            self.assertIsNone(matched(self.row))
        self.assertIsNone(matched(dict(self.row, body=self.row["body"].replace("checked", "altered"))))
        self.assertIsNone(audit.receipt_verdict(self.row, 9, BASE, HEAD, []))
        for verdict in ("Failed", "Inconclusive"):
            row = dict(self.row, body=self.row["body"].replace("Passed", verdict))
            self.assertIsNone(matched(row))
            with patch.object(audit, "valid_signature", return_value=True):
                self.assertEqual(matched(row), verdict)
                with self.assertRaises(ValueError):
                    audit.verify(9, BASE, HEAD, CHANGES, lambda _: [row])

    def test_only_covered_prs_require_the_infrastructure_policy(self):
        changes = [dict(CHANGE, filename="tools/agentic_qa/design.py")]
        digest = hashlib.sha256(audit.POLICY.encode()).hexdigest()
        self.assertIn(digest, audit.header(9, BASE, HEAD, CHANGES, "Passed"))
        header = audit.header(9, BASE, HEAD, changes, "Passed")
        self.assertNotIn(digest, header)
        self.assertIn(hashlib.sha256(audit.policy_for(changes).encode()).hexdigest(), header)
        with patch("design_schema.INFRASTRUCTURE", ("different",)):
            self.assertNotEqual(header, audit.header(9, BASE, HEAD, changes, "Passed"))

    def test_only_valid_outdated_description_is_a_refresh_signal(self):
        from test_design import proposal
        pr = dict(title="Tab selection", body="Last tab")
        payload = dict(design=dict(proposal(), rounds=1, findings=[]),
                       description=hashlib.sha256(b"Tab selection\nLast tab").hexdigest())

        def receipt(data):
            raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
            marker = "\nQA_DESIGN_V1=" + base64.b64encode(raw).decode()
            return dict(self.row, body=self.row["body"].replace("</pre>", marker + "</pre>"))

        valid = receipt(payload)
        self.assertTrue(audit.description_matches(valid, pr))
        self.assertFalse(audit.description_matches(valid, dict(pr, title="Updated")))
        self.assertFalse(audit.description_matches(valid, dict(pr, body=None)))
        for row in (self.row, receipt({}), receipt(dict(payload, design={})),
                    receipt(dict(payload, description="wrong")), receipt(dict(payload, description=None)),
                    receipt(dict(payload, extra="untrusted")),
                    dict(valid, body=valid["body"].replace("QA_DESIGN_V1=", "QA_DESIGN_V1=??")),
                    dict(valid, body=valid["body"].replace("<pre>", "<pre>\nQA_DESIGN_V1=duplicate"))):
            with self.assertRaises(ValueError):
                audit.description_matches(row, pr)

    def test_paginated_and_bound(self):
        pages = {"pulls/9/reviews?per_page=100&page=1": [dict(self.row, body="Normal")] * 100,
                 "pulls/9/reviews?per_page=100&page=2": [self.row]}
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, pages.__getitem__), 42)
        for inputs in [(10, BASE, HEAD, CHANGES), (9, HEAD, HEAD, CHANGES),
                       (9, BASE, BASE, CHANGES), (9, BASE, HEAD, [])]:
            with self.assertRaises(ValueError):
                audit.verify(*inputs, lambda _: [self.row])

    def test_invalid_or_missing(self):
        for edit in [dict(user=dict(self.row["user"], id=1)), dict(body="Regular review"),
                     dict(state="DISMISSED"), dict(body=self.row["body"].replace("checked", "changed"))]:
            with self.assertRaises(ValueError):
                audit.verify(9, BASE, HEAD, CHANGES, lambda _: [dict(self.row, **edit)])
        for verdict in ("Failed", "Inconclusive", "Pending"):
            newer = dict(self.row, id=43, body=audit.TITLE + "\n" + verdict)
            with self.assertRaises(ValueError):
                audit.verify(9, BASE, HEAD, CHANGES, lambda _: [newer, self.row])
