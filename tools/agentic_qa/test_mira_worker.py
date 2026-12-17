# SPDX-License-Identifier: MPL-2.0
import asyncio
import base64
import hmac
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import mira_audit as audit
import mira_worker as worker

HEAD = "a" * 40
BASE = "b" * 40
CHANGE = dict(filename="ui.ts", status="modified", additions=1, deletions=1,
              patch="@@ -1 +1 @@\n-old\n+new")
CHANGES = [CHANGE]


class StaticQA(unittest.IsolatedAsyncioTestCase):
    def test_webhook(self):
        data = dict(action="synchronize", number=9, installation=dict(id=worker.INSTALLATION),
                    repository=dict(id=437505831, full_name=audit.REPO, private=False),
                    pull_request=dict(head=dict(sha=HEAD), user=dict(type="Bot")))
        raw = json.dumps(data).encode()
        headers = {b"x-github-event": b"pull_request",
                   b"x-hub-signature-256": b"sha256=" + hmac.digest(b"test", raw, "sha256").hex().encode()}
        self.assertEqual(worker.event(headers, raw, b"test"), (9, HEAD))
        self.assertIsNone(worker.event(headers, raw + b" ", b"test"))

    async def test_missing_inputs_and_gaps(self):
        llm = AsyncMock()
        matrix = {"_qa/cases.yaml": "example"}
        for result, files, changes, expected in [
            ("Passed", matrix, CHANGES, "Passed"),
            ("Passed", matrix, [dict(CHANGE, additions=2)], "Inconclusive"),
            ("Passed", {}, CHANGES, "Inconclusive"),
            ("Failed", {}, CHANGES, "Failed"),
        ]:
            llm.complete_with_tools.return_value = json.dumps(dict(verdict=result, report="ui.ts: check changed UI behavior", reviewed=["1.1"]))
            self.assertEqual((await worker.assess(llm, changes, files, BASE, HEAD))[0], expected)

    async def test_all_portions_and_summary_include_revision_and_mode_policy(self):
        llm = AsyncMock()
        llm.complete_with_tools.side_effect = [
            json.dumps(dict(verdict="Passed", report="ui.ts, a and b: coverage checked", reviewed=ids))
            for ids in (["1.1"], ["2.1", "2.2"], ["1", "2"])]
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        verdict, _ = await worker.assess(llm, CHANGES, files, BASE, HEAD)
        self.assertEqual(verdict, "Passed")
        summary = json.loads(llm.complete_with_tools.call_args.args[0][1]["content"])
        self.assertEqual([[r["path"] for r in m["assigned"]] for m in summary["manifest"]],
                         [["a"], ["b", "ui.ts"]])
        self.assertEqual(llm.complete_with_tools.call_count, 3)
        for call in llm.complete_with_tools.call_args_list:
            system, data = call.args[0]
            self.assertIn("Do not demand Stable-only packages", system["content"])
            snapshot = json.loads(data["content"])
            self.assertEqual((snapshot["base"], snapshot["head"], snapshot["case_revision"]),
                             (BASE, HEAD, HEAD))

    async def test_missing_duplicate_and_cross_portion_ids_block_success(self):
        files = {"_qa/cases.yaml": "matrix", "a": "x"*90000, "b": "y"*90000}
        for index, bad in [(0, []), (1, ["2.1", "2.1"]), (1, ["1.1", "2.2"]), (2, ["1"])]:
            ids = [["1.1"], ["2.1", "2.2"], ["1", "2"]]
            ids[index] = bad
            llm = AsyncMock()
            llm.complete_with_tools.side_effect = [
                json.dumps(dict(verdict="Passed", report="ui.ts, a and b: coverage checked", reviewed=v)) for v in ids]
            verdict, report = await worker.assess(llm, CHANGES, files, BASE, HEAD)
            self.assertEqual(verdict, "Inconclusive")
            self.assertIn("inspection IDs", report)


class Delivery(unittest.IsolatedAsyncioTestCase):
    """Exercise publication and replay with ephemeral OpenSSL keys and no network."""

    def setUp(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import MagicMock

        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.openssl("genpkey", "-algorithm", "ED25519", "-out", "test-key")
        public = self.openssl("pkey", "-in", "test-key", "-pubout").decode()
        self.enterContext(patch.object(audit, "PUBLIC", public))
        self.pr = dict(changed_files=1, additions=1, deletions=1, state="open",
                       head=dict(sha=HEAD), base=dict(sha=BASE))
        self.rows = []
        self.files = CHANGES
        client = MagicMock()
        client.return_value.__aenter__.return_value.request = self.request
        self.model = AsyncMock()
        self.model.complete_with_tools.return_value = json.dumps(
            dict(verdict="Passed", reviewed=["1.1"], report="ui.ts: common.smoke exercises the new UI"))
        self.enterContext(patch.dict(sys.modules, {
            "httpx": SimpleNamespace(AsyncClient=client),
            "mira.llm": SimpleNamespace(create_llm=lambda _: self.model),
        }))
        self.enterContext(patch.object(worker, "sources", AsyncMock(return_value={
            "_qa/cases.yaml": "area: common\nitems:\n  - id: smoke"})))
        self.args = 9, HEAD, AsyncMock(), SimpleNamespace(llm=None), self

    def openssl(self, *args):
        return subprocess.check_output(["openssl", *args], cwd=self.root)

    def sign(self, msg):
        (self.root / "test-message").write_bytes(msg)
        return self.openssl("pkeyutl", "-sign", "-inkey", "test-key", "-rawin", "-in", "test-message")

    async def request(self, method, endpoint, **kwargs):
        from unittest.mock import Mock

        if method == "POST":
            payload = kwargs["json"]
            self.assertEqual((payload["event"], payload["commit_id"]), ("COMMENT", HEAD))
            data = dict(id=len(self.rows)+1, user=dict(login="floorp-review[bot]", type="Bot", id=369911452),
                        state="COMMENTED", commit_id=HEAD, body=payload["body"])
            self.rows.append(data)
        else:
            data = {"pulls/9": self.pr, "pulls/9/files?per_page=100&page=1": self.files,
                    "pulls/9/reviews?per_page=100&page=1": self.rows}[endpoint]
        response = Mock()
        response.raise_for_status.return_value.json.return_value = data
        return response

    async def test_publish_replay_and_signed_failure(self):
        with patch.object(audit, "POLICY", "old"):
            await worker.review(*self.args)
        await worker.review(*self.args)
        await worker.review(*self.args)
        self.assertEqual(audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows), 2)
        self.assertEqual(self.model.complete_with_tools.await_count, 2)
        # An independent later failure must supersede even a valid pass.
        self.rows.append(dict(self.rows[-1], id=3, state="DISMISSED"))
        self.model.complete_with_tools.return_value = json.dumps(
            dict(verdict="Failed", reviewed=["1.1"], report="ui.ts: missing assertion"))
        await worker.review(*self.args)
        await worker.review(*self.args)
        self.assertEqual(len(self.rows), 4)
        self.assertEqual(audit.receipt_verdict(self.rows[-1], 9, BASE, HEAD, CHANGES), "Failed")
        with self.assertRaises(ValueError):
            audit.verify(9, BASE, HEAD, CHANGES, lambda _: self.rows)

    async def test_incomplete_inventory_never_signed(self):
        for files in ([], [dict(CHANGE, additions=2)]):
            self.files = files
            with self.assertRaises(worker.AuditError):
                await worker.review(*self.args)
        self.assertFalse(self.rows)
        self.model.complete_with_tools.assert_not_awaited()

    async def test_head_moves_during_review(self):
        def moved(*_):
            self.pr["head"]["sha"] = "c"*40
            return json.dumps(dict(verdict="Passed", reviewed=["1.1"], report="ui.ts: text changed"))
        self.model.complete_with_tools.side_effect = moved
        await worker.review(*self.args)
        self.assertFalse(self.rows)

    @patch("mira_worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_id_only_and_malformed_response(self, sleep):
        for raw in ("{", "{}", json.dumps(dict(verdict="Passed", reviewed=["1.1"],
                                               report="Everything looks good"))):
            self.rows.clear()
            self.model.complete_with_tools.return_value = raw
            await worker.review(*self.args)
            self.assertEqual(audit.receipt_verdict(self.rows[-1], 9, BASE, HEAD, CHANGES), "Inconclusive")

    async def test_retry_is_bounded_and_safe(self):
        with patch.object(worker.asyncio, "sleep", AsyncMock()) as sleep:
            operation = AsyncMock(side_effect=[TimeoutError("private"), "ok"])
            self.assertEqual(await worker.retry("files", operation), "ok")
            operation = AsyncMock(side_effect=TimeoutError("private"))
            with self.assertRaises(worker.AuditError) as error:
                await worker.retry("tree", operation)
            self.assertEqual(str(error.exception), "tree: timeout")
            self.assertEqual(operation.await_count, 3)
            self.assertEqual(sleep.await_count, 3)


class Intake(unittest.IsolatedAsyncioTestCase):
    def test_signed_events_still_require_the_expected_scope(self):
        repo = dict(id=437505831, full_name=audit.REPO, private=False)
        data = dict(action="opened", number=9, installation=dict(id=worker.INSTALLATION),
                    repository=repo, pull_request=dict(head=dict(sha=HEAD)))
        for change in [dict(action="closed"), dict(installation=dict(id=0)),
                       dict(repository=dict(repo, private=True)), dict(repository=dict(repo, id=0)),
                       dict(number=True), dict(pull_request=dict(head=dict(sha="short")))]:
            raw = json.dumps(dict(data, **change)).encode()
            headers = {b"x-github-event": b"pull_request",
                       b"x-hub-signature-256": b"sha256=" + hmac.digest(b"test", raw, "sha256").hex().encode()}
            with self.subTest(change=change):
                self.assertIsNone(worker.event(headers, raw, b"test"))

    async def test_sources_require_complete_tracked_matrix_and_spec(self):
        files = {"_qa/cases.yaml": "spec: ui.ts", "ui.ts": "content"}
        nodes = [dict(path=k, mode="100644", type="blob", sha=str(i)*40, size=len(v))
                 for i, (k, v) in enumerate(files.items())]
        blobs = [dict(sha=n["sha"], content=base64.b64encode(files[n["path"]].encode()).decode())
                 for n in nodes]
        tree = dict(truncated=False, tree=nodes)
        get = AsyncMock(side_effect=[tree, *blobs])
        self.assertEqual(await worker.sources(get, HEAD), files)
        self.assertEqual([call.args[0] for call in get.await_args_list],
                         [f"git/trees/{HEAD}?recursive=1", *["git/blobs/" + n["sha"] for n in nodes]])
        for responses in [[dict(tree, truncated=True)], [dict(tree, tree=nodes[:1]), blobs[0]],
                          [tree, dict(blobs[0], sha=HEAD)], [tree, blobs[0], dict(blobs[1], content="")],
                          [dict(tree, tree=[dict(nodes[0], mode="120000")])]]:
            with self.assertRaises(worker.AuditError):
                await worker.sources(AsyncMock(side_effect=responses), HEAD)

    async def test_queue_persists_failures_across_restarts_and_holds_after_three(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        job = root / f"9-{HEAD}"
        job.touch()

        async def drain_once():
            companion = object.__new__(worker.Companion)
            companion.queue, companion.args = root, ()
            companion.wake = asyncio.Event()
            with patch.object(companion.wake, "wait", AsyncMock(side_effect=asyncio.CancelledError)):
                with self.assertRaises(asyncio.CancelledError):
                    await companion.drain()

        with patch.object(worker, "review", AsyncMock(side_effect=TimeoutError)) as review:
            for count in ("1", "2"):
                await drain_once()
                self.assertEqual(job.read_text(), count)
            await drain_once()
            self.assertFalse(job.exists())
            self.assertTrue(job.with_suffix(".held").exists())
            await drain_once()
            self.assertEqual(review.await_count, 3)
        job.touch()
        with patch.object(worker, "review", AsyncMock()) as review:
            await drain_once()
            review.assert_awaited_once_with(9, HEAD)
            self.assertFalse(job.exists())
