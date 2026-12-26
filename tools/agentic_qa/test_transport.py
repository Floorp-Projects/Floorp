# SPDX-License-Identifier: MPL-2.0
"""Exercise streaming checks and real ZIPs without a GitHub token or browser."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import warnings
from zipfile import ZipFile, ZipInfo

import transport


def archive(*entries):
    payload = BytesIO()
    with ZipFile(payload, "w") as output:
        for name, data in entries:
            output.writestr(name, data)
    return payload.getvalue()


class Transport(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.download = self.root / "payload"
        self.command = self.enterContext(patch("transport.subprocess.Popen"))
        self.process = self.command.return_value.__enter__.return_value
        self.timer = self.enterContext(patch("transport.Timer"))

    def serve(self, data, status=0):
        self.process.stdout = BytesIO(data)
        self.process.wait.return_value = self.process.poll.return_value = status
        return sha256(data).hexdigest()

    def test_only_numeric_artifacts_and_assets_in_this_repository(self):
        for endpoint in ("actions/artifacts/0/zip", "actions/artifacts/42/zip?x",
                         "releases/assets/../42", "https://example.com/package"):
            with self.subTest(endpoint=endpoint), self.assertRaises(ValueError):
                transport.download(endpoint, self.download, "0" * 64, 10)
        self.command.assert_not_called()
        data = b"r" * (1024**2 + 1)
        transport.download("releases/assets/123", self.download, self.serve(data), len(data))
        self.assertEqual(self.download.read_bytes(), data)
        self.assertIn("repos/Floorp-Projects/Floorp/releases/assets/123", self.command.call_args.args[0])
        self.assertEqual(self.command.call_args.args[0][-2:], ["-H", "Accept: application/octet-stream"])
        self.timer.assert_called_once_with(300, self.process.kill)
        self.timer.return_value.start.assert_called_once()
        self.timer.return_value.cancel.assert_called_once()

    def test_reject_empty_failed_or_changed_bytes(self):
        for i, (body, exit_code, expected) in enumerate([
            (b"", 0, b""), (b"partial", 1, b"partial"), (b"new", 0, b"old"),
        ]):
            self.serve(body, exit_code)
            with self.subTest(i=i), self.assertRaises(ValueError):
                transport.download("actions/artifacts/2/zip", self.root / str(i),
                                   sha256(expected).hexdigest(), 128)

    def test_oversize_stream_terminates_download(self):
        digest = self.serve(b"abc")
        self.process.poll.return_value = None
        with self.assertRaises(ValueError):
            transport.download("actions/artifacts/2/zip", self.download, digest, 2)
        self.process.kill.assert_called_once()
        self.timer.return_value.start.assert_called_once()
        self.timer.return_value.cancel.assert_called_once()
        self.assertLessEqual(self.download.stat().st_size, 2)

    def test_single_pinned_installer_and_prelaunch_recheck(self):
        name = transport.PACKAGES["linux-x64"]
        payload = archive((name, b"installer"))
        candidate = dict(target="linux-x64", artifact=9, digest=self.serve(payload))
        package = transport.fetch_package(candidate, self.root / "current")
        self.assertEqual(package.read_bytes(), b"installer")
        self.assertIn("repos/Floorp-Projects/Floorp/actions/artifacts/9/zip", self.command.call_args.args[0])
        self.assertNotIn("Accept: application/octet-stream", self.command.call_args.args[0])
        source = package.parent / "package.zip"
        transport.verify_package(source, candidate["digest"])
        source.write_bytes(b"another package")
        with self.assertRaises(ValueError):
            transport.verify_package(source, candidate["digest"])
        for files in [[("other.tar.xz", b"x")], [(name, b"x"), ("extra", b"y")]]:
            with self.subTest(files=files), self.assertRaises(ValueError):
                transport.unpack(BytesIO(archive(*files)), self.root, 50, name)

    def test_product_launch_uses_freshly_verified_bytes(self):
        import product
        target = "linux-x64"
        name = transport.PACKAGES[target]
        payload = archive((name, b"original"))
        build = dict(target=target, artifact=9, digest=self.serve(payload), head="a"*40, build_id="123")
        fetched = transport.fetch_package(build, self.root / "current")
        fetched.write_bytes(b"stale")
        plan = dict(mode="pr-trial", run=1, attempt=1, candidates={target: build}, cases=[])
        (self.root / "plan.json").write_bytes(product.canonical(plan))
        env = dict(GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", QA_KIND="pr-trial",
                   QA_TARGET=target, QA_PLAN_SHA=product.digest(plan))
        self.enterContext(patch.dict("os.environ", env, clear=True))
        self.enterContext(patch("sys.argv", ["product.py", "run"]))
        self.enterContext(patch.object(product, "WORK", self.root))
        self.enterContext(patch.object(product, "OUTPUT", self.root))
        self.enterContext(patch.object(product, "record"))
        execute = self.enterContext(patch("browser.execute", return_value=[]))
        source = fetched.parent / "package.zip"
        source.write_bytes(archive((name, b"different")))
        with self.assertRaisesRegex(ValueError, "Package bytes changed"):
            product.main()
        execute.assert_not_called()
        source.write_bytes(payload)
        product.main()
        self.assertEqual(execute.call_args.args[0].read_bytes(), b"original")

    def test_previous_stable_must_match_target(self):
        previous = dict(target="linux-x64", name=transport.PACKAGES["linux-arm64"],
                        asset=1, sha256=self.serve(b"previous"))
        with self.assertRaises(ValueError):
            transport.fetch_package(previous, self.root / "wrong")
        self.command.assert_not_called()
        previous["name"] = transport.PACKAGES["linux-x64"]
        path = transport.fetch_package(previous, self.root / "previous")
        self.assertEqual(path.read_bytes(), b"previous")

    def test_evidence_must_be_flat_regular_and_bounded(self):
        link = ZipInfo("linked.json")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        for name in ["../escape.json", "nested/log.json", "logs\\event.png", "input.py", link]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                transport.unpack(BytesIO(archive((name, b"x"))), self.root, 100)
        for payload, limit in [
            (archive(), 100), (archive(("empty.json", b"")), 100),
            (archive(("a.png", b"x"*50), ("b.png", b"y"*51)), 100),
            (archive(("big.png", b"x" * 101)), 100),
            (archive(*[(f"{n}.json", b"x") for n in range(257)]), 300),
            (archive(("event.png-extra", b"x")).replace(b".png-extra", b".png\x00extra"), 100),
        ]:
            with self.assertRaises(ValueError):
                transport.unpack(BytesIO(payload), self.root, limit)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_evidence_cannot_overwrite_an_existing_path(self):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            duplicate = archive(("results.json", b"first"), ("results.json", b"second"))
        with self.assertRaises((FileExistsError, ValueError)):
            transport.unpack(BytesIO(duplicate), self.root, 100)
        path = self.root / "results.json"
        if path.exists():
            self.assertEqual(path.read_bytes(), b"first")


class Evidence(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.plan = dict(mode="pr", run=30, attempt=2, head="a" * 40, base="b" * 40,
                         candidates={"linux-arm64": {}})
        payload = archive(("results.json", b"[]"), ("1.png", b"screen"))
        self.entry = dict(name="qa-results-30-2-linux-arm64", id=900,
                          digest="sha256:" + sha256(payload).hexdigest(),
                          workflow_run=dict(id=30, head_sha=self.plan["base"]),
                          expired=False, size_in_bytes=len(payload))
        self.listing = self.enterContext(patch("transport.github_api"))
        self.fetch = self.enterContext(patch("transport.download"))
        self.fetch.side_effect = lambda endpoint, path, digest, limit: path.write_bytes(payload)

    def test_result_is_bound_to_attempt_and_downloaded_by_digest(self):
        self.listing.return_value = dict(total_count=2, artifacts=[
            dict(self.entry, id=899, name="qa-results-30-1-linux-arm64"), self.entry,
        ])
        roots, receipts = transport.fetch_results(self.plan, self.root)
        self.listing.assert_called_once_with("actions/runs/30/artifacts?per_page=100")
        self.fetch.assert_called_once_with("actions/artifacts/900/zip", self.root / "linux-arm64.zip",
                                           self.entry["digest"][7:], 96 * 1024**2)
        self.assertEqual(receipts["linux-arm64"], dict(artifact=900, digest=self.entry["digest"]))
        self.assertEqual((roots["linux-arm64"] / "results.json").read_bytes(), b"[]")

    def test_trials_use_disjoint_names_and_the_workflow_head(self):
        self.plan.update(mode="release-trial", workflow_head="c" * 40)
        self.listing.return_value = dict(total_count=1, artifacts=[self.entry])
        with self.assertRaises(ValueError):
            transport.fetch_results(self.plan, self.root)
        self.entry["name"] = "release-trial-30-2-linux-arm64"
        with self.assertRaises(ValueError):
            transport.fetch_results(self.plan, self.root)
        self.entry["workflow_run"]["head_sha"] = self.plan["workflow_head"]
        roots, _ = transport.fetch_results(self.plan, self.root)
        self.assertIn("linux-arm64", roots)
        self.plan.update(mode="pr")
        with self.assertRaises(ValueError):
            transport.fetch_results(self.plan, self.root)

    def test_stable_results_run_on_the_release_revision(self):
        self.plan["mode"] = "stable"
        self.entry["workflow_run"]["head_sha"] = self.plan["head"]
        self.listing.return_value = dict(total_count=1, artifacts=[self.entry])
        roots, _ = transport.fetch_results(self.plan, self.root)
        self.assertIn("linux-arm64", roots)

    def test_reject_one_artifact_claimed_by_two_targets(self):
        self.plan["candidates"]["windows-x64"] = {}
        self.listing.return_value = dict(total_count=2, artifacts=[
            self.entry, dict(self.entry, name="qa-results-30-2-windows-x64"),
        ])
        with self.assertRaisesRegex(ValueError, "Reused"):
            transport.fetch_results(self.plan, self.root)
        self.fetch.assert_not_called()

    def test_zip_size_must_match_the_github_record(self):
        self.listing.return_value = dict(total_count=1, artifacts=[dict(self.entry, size_in_bytes=1)])
        with self.assertRaisesRegex(ValueError, "size changed"):
            transport.fetch_results(self.plan, self.root)

    def test_incomplete_duplicate_or_unbound_evidence_is_rejected_before_download(self):
        for count, entries in [
            (0, []), (2, [self.entry]), (2, [self.entry, dict(self.entry, id=901)]),
            (1, [dict(self.entry, name="qa-results-30-1-linux-arm64")]),
            (1, [dict(self.entry, name="qa-results-30-2-macos-arm64")]),
            (1, [dict(self.entry, workflow_run=dict(id=31, head_sha=self.plan["base"]))]),
            (1, [dict(self.entry, workflow_run=dict(id=30, head_sha=self.plan["head"]))]),
            (1, [dict(self.entry, size_in_bytes=0)]), (1, [dict(self.entry, size_in_bytes=96*1024**2+1)]),
            (1, [dict(self.entry, id=True)]), (1, [dict(self.entry, digest=None)]),
            (1, [dict(self.entry, expired=True)]), (1, [dict(self.entry, digest="unverified")]),
        ]:
            self.listing.return_value = dict(total_count=count, artifacts=entries)
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                transport.fetch_results(self.plan, self.root)
        self.fetch.assert_not_called()
