# SPDX-License-Identifier: MPL-2.0
import hashlib
import http.client
import json
import os
from pathlib import Path
import tempfile
import textwrap
import unittest
from unittest.mock import patch

import cycle
import delivery as d
import fortnight as release
import release_feed
import test_release_feed as fixture
import update_feed


RUN_PATH = ".github/workflows/daylight-deliver.yml"
WORKFLOW_ID = 461347241


def plan_fixture():
    files = {
        name: [index, *row]
        for index, (name, row) in enumerate(sorted(fixture.payload_files().items()), 1)
    }
    root = Path(tempfile.mkdtemp())
    feed = fixture.feed_fixture(root)
    raw_without_asset = release_feed.build(fixture.RELEASE_ID, fixture.COMMIT, files, feed)
    files[release_feed.ASSET] = [
        77, len(raw_without_asset), "sha256:" + hashlib.sha256(raw_without_asset).hexdigest(),
    ]
    plan = {
        "previous": 1,
        "release": fixture.RELEASE_ID,
        "tag": fixture.TAG,
        "commit": fixture.COMMIT,
        "files": files,
    }
    return plan, feed, raw_without_asset


def producer_run(**changes):
    run = {
        "id": 4242,
        "repository": {"id": 437505831},
        "head_repository": {"id": 437505831},
        "event": "schedule",
        "path": RUN_PATH,
        "workflow_id": WORKFLOW_ID,
        "run_attempt": 1,
        "head_branch": "main",
        "head_sha": "f" * 40,
        "status": "completed",
        "conclusion": "success",
    }
    run.update(changes)
    return run


def proof_artifact(plan, raw, *, expired=False, run_id=4242, digest=None):
    return {
        "id": 8888,
        "name": release_feed.proof_name(plan["release"]),
        "expired": expired,
        "size_in_bytes": len(raw),
        "digest": digest or "sha256:" + hashlib.sha256(raw).hexdigest(),
        "workflow_run": {"id": run_id, "head_sha": "f" * 40},
    }


def signal_scripts():
    workflow = (Path(__file__).resolve().parents[1] / "workflows/daylight-feed-signal.yml").read_text()
    scripts = []
    for part in workflow.split("python3 - <<'PY'\n")[1:]:
        scripts.append(textwrap.dedent(part.split("\n          PY", 1)[0]))
    return scripts


def signal_environment(output):
    return {
        "GH_TOKEN": "github-token",
        "GITHUB_OUTPUT": str(output),
        "CURRENT_REPOSITORY_ID": "437505831",
        "CURRENT_REF": "refs/heads/main",
        "CURRENT_REF_PROTECTED": "true",
        "SOURCE_RUN_ID": "4242",
        "SOURCE_STATUS": "completed",
        "SOURCE_CONCLUSION": "success",
        "SOURCE_EVENT": "schedule",
        "SOURCE_WORKFLOW_ID": "461347241",
        "SOURCE_PATH": ".github/workflows/daylight-deliver.yml",
        "SOURCE_REPOSITORY_ID": "437505831",
        "SOURCE_HEAD_REPOSITORY_ID": "437505831",
        "SOURCE_HEAD_BRANCH": "main",
        "SOURCE_HEAD_SHA": "f" * 40,
        "SOURCE_RUN_ATTEMPT": "1",
    }


def execute_inline(script, env, *, status=200, payload=b""):
    connections = []

    class Response:
        def __init__(self):
            self.status = status

        def read(self, _limit=-1):
            return payload

    class Connection:
        def __init__(self, host, port, timeout):
            self.host = host
            self.port = port
            self.timeout = timeout
            self.calls = []
            self.response = Response()

        def request(self, *args, **kwargs):
            self.calls.append((args, kwargs))

        def getresponse(self):
            return self.response

        def close(self):
            pass

    def factory(host, port, timeout):
        connection = Connection(host, port, timeout)
        connections.append(connection)
        return connection

    code = 0
    with patch.dict(os.environ, env, clear=True), \
            patch.object(http.client, "HTTPSConnection", side_effect=factory):
        try:
            exec(compile(script, "inline-signal", "exec"), {"__name__": "__main__"})
        except SystemExit as error:
            code = error.code or 0
    return code, connections


class AutomaticReleaseFeed(unittest.TestCase):
    def test_automatic_feed_requires_exactly_the_seventh_public_asset(self):
        plan, feed, raw = plan_fixture()
        self.assertEqual(d.automatic_feed(plan, feed), raw)

        legacy = dict(plan, files={k: v for k, v in plan["files"].items() if k != release_feed.ASSET})
        self.assertIsNone(d.automatic_feed(legacy, feed))

        unexpected = dict(plan, files=dict(plan["files"]))
        unexpected["files"]["unexpected"] = unexpected["files"].pop(release_feed.ASSET)
        missing_product = dict(plan, files=dict(plan["files"]))
        del missing_product["files"]["floorp-daylight-linux-full.mar"]
        changed = dict(plan, files={k: list(v) for k, v in plan["files"].items()})
        changed["files"][release_feed.ASSET][2] = "sha256:" + "0" * 64
        for name, value in (("unexpected", unexpected), ("missing-product", missing_product),
                            ("changed", changed)):
            with self.subTest(case=name), self.assertRaises(ValueError):
                d.automatic_feed(value, feed)

    def test_proof_status_distinguishes_current_missing_and_expired_proof(self):
        plan, _feed, raw = plan_fixture()
        artifact = proof_artifact(plan, raw)
        name = release_feed.proof_name(plan["release"])
        inventory = f"actions/artifacts?name={name}&per_page=100"

        def api(artifacts, run=None):
            def read(path):
                if path == inventory:
                    return {"total_count": len(artifacts), "artifacts": artifacts}
                self.assertEqual(path, "actions/runs/4242")
                return run if run is not None else producer_run()
            return read

        with patch.object(release, "api", side_effect=api([])):
            self.assertEqual(d.proof_status(plan, raw), "missing")
        with patch.object(release, "api", side_effect=api([proof_artifact(plan, raw, expired=True)])):
            self.assertEqual(d.proof_status(plan, raw), "expired")
        with patch.object(release, "api", side_effect=api([artifact])):
            self.assertEqual(d.proof_status(plan, raw), "current")

        for field, value in (("conclusion", "failure"), ("event", "workflow_dispatch"),
                             ("run_attempt", 2), ("head_branch", "topic"),
                             ("path", ".github/workflows/other.yml"), ("workflow_id", 1)):
            with self.subTest(untrusted=field), patch.object(
                    release, "api", side_effect=api([artifact], producer_run(**{field: value}))):
                self.assertEqual(d.proof_status(plan, raw), "missing")

    def test_proof_status_rejects_conflicting_duplicate_or_incomplete_proof_inventory(self):
        plan, _feed, raw = plan_fixture()
        artifact = proof_artifact(plan, raw)
        name = release_feed.proof_name(plan["release"])
        inventory = f"actions/artifacts?name={name}&per_page=100"

        def read(total, artifacts, run=None):
            def api(path):
                if path == inventory:
                    return {"total_count": total, "artifacts": artifacts}
                return run or producer_run()
            return api

        wrong_digest = proof_artifact(plan, raw, digest="sha256:" + "0" * 64)
        wrong_size = proof_artifact(plan, raw)
        wrong_size["size_in_bytes"] += 1
        duplicate = proof_artifact(plan, raw) | {"id": 8889}
        cases = [
            (2, [artifact], "Incomplete"),
            (1, [wrong_digest], "Conflicting"),
            (1, [wrong_size], "Conflicting"),
            (2, [artifact, duplicate], "Ambiguous"),
        ]
        for index, (total, artifacts, message) in enumerate(cases):
            with self.subTest(case=index), patch.object(release, "api", side_effect=read(total, artifacts)), \
                    self.assertRaisesRegex(ValueError, message):
                d.proof_status(plan, raw)

    def test_publish_proof_writes_exact_bytes_only_after_public_crosscheck(self):
        plan, feed, raw = plan_fixture()
        record = d.plan_record(plan, feed)
        due = d.datetime.now(d.timezone.utc) + d.timedelta(days=13, hours=23)
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        output = tmp / "github-output"
        output.write_text("")
        env = {"GITHUB_OUTPUT": str(output)}
        calls = []

        def note(name):
            def wrapped(*args, **kwargs):
                calls.append(name)
                if name == "download":
                    return raw
                if name == "status":
                    return "missing"
                return None
            return wrapped

        with patch.dict(os.environ, env), \
                patch.object(release, "previous", return_value=(dict(id=1), due)), \
                patch.object(d, "feed_preflight", side_effect=lambda: calls.append("preflight")), \
                patch.object(d, "reconcile", side_effect=lambda *_: calls.append("reconcile") or record), \
                patch.object(d, "proof_status", side_effect=note("status")), \
                patch.object(d, "download_public_feed", side_effect=note("download")):
            d.publish_proof(tmp)
        self.assertEqual(calls, ["preflight", "reconcile", "status", "download"])
        proof = tmp / release_feed.proof_name(plan["release"])
        self.assertEqual(proof.read_bytes(), raw)
        emitted = output.read_text()
        self.assertIn("proof_needed=true", emitted)
        self.assertIn("proof_state=missing", emitted)
        self.assertIn("proof_digest=" + hashlib.sha256(raw).hexdigest(), emitted)
        self.assertIn("proof_path=" + str(proof), emitted)

    def test_publish_proof_is_idempotent_and_never_proofs_unapproved_or_mismatched_assets(self):
        plan, feed, raw = plan_fixture()
        record = d.plan_record(plan, feed)
        due = d.datetime.now(d.timezone.utc) + d.timedelta(days=13, hours=23)
        legacy_files = {k: v for k, v in plan["files"].items() if k != release_feed.ASSET}
        legacy = d.plan_record(dict(plan, files=legacy_files), feed)

        for name, current_record, state, downloaded in (
            ("current-proof", record, "current", raw),
            ("legacy-record", legacy, "missing", raw),
            ("mismatched-public-asset", record, "missing", raw + b"\n"),
        ):
            tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
            output = tmp / "github-output"
            output.write_text("")
            with self.subTest(case=name), patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}), \
                    patch.object(release, "previous", return_value=(dict(id=1), due)), \
                    patch.object(d, "feed_preflight"), \
                    patch.object(d, "reconcile", return_value=current_record), \
                    patch.object(d, "proof_status", return_value=state), \
                    patch.object(d, "download_public_feed", return_value=downloaded):
                if name == "current-proof":
                    d.publish_proof(tmp)
                    self.assertIn("proof_needed=false", output.read_text())
                else:
                    with self.assertRaises(ValueError):
                        d.publish_proof(tmp)
            self.assertFalse((tmp / release_feed.proof_name(plan["release"])).exists())


    def test_lookup_reports_missing_and_expired_proof_unambiguously(self):
        plan, feed, raw = plan_fixture()
        record = d.plan_record(plan, feed)
        due = d.datetime.now(d.timezone.utc) + d.timedelta(days=13, hours=23)
        for state in ("missing", "expired", "current"):
            with self.subTest(state=state), \
                    patch.object(release, "previous", return_value=(dict(id=1), due)), \
                    patch.object(d, "reconcile", return_value=record), \
                    patch.object(d, "proof_status", return_value=state):
                found = d.lookup(Path(self.enterContext(tempfile.TemporaryDirectory())))
            expected_recovery = state if state in {"missing", "expired"} else None
            self.assertEqual(found, {"recovery": expected_recovery, "proof_state": state})

    def test_stable_busy_stops_before_record_or_public_asset_use(self):
        due = d.datetime.now(d.timezone.utc) + d.timedelta(days=13, hours=23)
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with patch.object(release, "previous", return_value=(dict(id=1), due)), \
                patch.object(d, "feed_preflight", side_effect=ValueError("Stable has priority")), \
                patch.object(d, "reconcile") as reconcile, \
                patch.object(d, "download_public_feed") as download, \
                self.assertRaisesRegex(ValueError, "Stable has priority"):
            d.publish_proof(tmp)
        reconcile.assert_not_called()
        download.assert_not_called()

    def test_public_feed_download_uses_fixed_public_asset_url_and_limit(self):
        class Response:
            status = 200

            def __init__(self, raw):
                self.raw = raw

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit=-1):
                return self.raw

        calls = []

        def opener(request, timeout):
            calls.append(request)
            return Response(b"{}")

        self.assertEqual(d.download_public_feed(fixture.TAG, opener=opener), b"{}")
        request, = calls
        self.assertEqual(
            request.full_url,
            "https://github.com/Floorp-Projects/Floorp/releases/download/" +
            fixture.TAG + "/" + release_feed.ASSET,
        )
        self.assertEqual(request.headers.get("Authorization"), None)

        with self.assertRaisesRegex(ValueError, "64 KiB"):
            d.download_public_feed(fixture.TAG, opener=lambda request, timeout: Response(b" " * (64 * 1024 + 1)))


    def test_signal_inline_scripts_compile_and_verify_only_exact_proof_metadata(self):
        verify, _dispatch = signal_scripts()
        compile(verify, "verify", "exec")
        plan, _feed, raw = plan_fixture()
        digest = hashlib.sha256(raw).hexdigest()
        artifact = {
            "id": 8888,
            "name": release_feed.proof_name(plan["release"]),
            "expired": False,
            "size_in_bytes": len(raw),
            "digest": "sha256:" + digest,
            "workflow_run": {
                "id": 4242,
                "repository_id": 437505831,
                "head_repository_id": 437505831,
                "head_branch": "main",
                "head_sha": "f" * 40,
            },
        }
        payload = json.dumps({"total_count": 1, "artifacts": [artifact]}).encode()
        output = Path(self.enterContext(tempfile.TemporaryDirectory())) / "out"
        output.write_text("")
        code, connections = execute_inline(verify, signal_environment(output), payload=payload)
        self.assertEqual(code, 0)
        self.assertIn("proof=true", output.read_text())
        self.assertIn("release=" + str(plan["release"]), output.read_text())
        connection, = connections
        self.assertEqual((connection.host, connection.port), ("api.github.com", 443))
        args, kwargs = connection.calls[0]
        self.assertEqual(args[:2], (
            "GET",
            "/repos/Floorp-Projects/Floorp/actions/runs/4242/artifacts?per_page=100",
        ))
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer github-token")

        for name, artifact_changes in (
            ("expired", {"expired": True}),
            ("bad-digest-format", {"digest": "sha256:not-a-sha256"}),
            ("wrong-run", {"workflow_run": artifact["workflow_run"] | {"id": 4243}}),
            ("wrong-artifact-repository", {"workflow_run": artifact["workflow_run"] | {"repository_id": 1}}),
            ("wrong-artifact-head-repository", {"workflow_run": artifact["workflow_run"] | {"head_repository_id": 1}}),
            ("wrong-artifact-branch", {"workflow_run": artifact["workflow_run"] | {"head_branch": "topic"}}),
            ("wrong-head", {"workflow_run": artifact["workflow_run"] | {"head_sha": "e" * 40}}),
            ("empty", {"size_in_bytes": 0}),
            ("bad-id", {"id": 0}),
            ("oversized", {"size_in_bytes": 64 * 1024 + 1}),
        ):
            bad = dict(artifact, **artifact_changes)
            payload = json.dumps({"total_count": 1, "artifacts": [bad]}).encode()
            output = Path(self.enterContext(tempfile.TemporaryDirectory())) / "out"
            output.write_text("")
            with self.subTest(invalid=name):
                code, _ = execute_inline(verify, signal_environment(output), payload=payload)
                self.assertNotEqual(code, 0)

        for name, inventory in (
            ("ambiguous", {"total_count": 2, "artifacts": [artifact, dict(artifact, id=8889)]}),
            ("incomplete", {"total_count": 2, "artifacts": [artifact]}),
        ):
            output = Path(self.enterContext(tempfile.TemporaryDirectory())) / "out"
            output.write_text("")
            with self.subTest(inventory=name):
                code, _ = execute_inline(
                    verify, signal_environment(output), payload=json.dumps(inventory).encode())
                self.assertNotEqual(code, 0)

    def test_signal_inline_verification_skips_idle_runs_and_rejects_untrusted_origin(self):
        verify, _dispatch = signal_scripts()
        output = Path(self.enterContext(tempfile.TemporaryDirectory())) / "out"
        output.write_text("")
        payload = json.dumps({"total_count": 0, "artifacts": []}).encode()
        code, connections = execute_inline(verify, signal_environment(output), payload=payload)
        self.assertEqual(code, 0)
        self.assertIn("proof=false", output.read_text())
        self.assertEqual(len(connections), 1)

        env = signal_environment(output) | {"SOURCE_EVENT": "workflow_dispatch"}
        code, connections = execute_inline(verify, env, payload=payload)
        self.assertNotEqual(code, 0)
        self.assertFalse(connections)

    def test_signal_inline_dispatch_uses_one_fixed_github_request_without_inputs(self):
        _verify, dispatch = signal_scripts()
        compile(dispatch, "dispatch", "exec")
        code, connections = execute_inline(dispatch, {"UPDATE_SERVER_TOKEN": "secret"}, status=204)
        self.assertEqual(code, 0)
        connection, = connections
        self.assertEqual((connection.host, connection.port), ("api.github.com", 443))
        args, kwargs = connection.calls[0]
        self.assertEqual(args[:2], (
            "POST",
            "/repos/Floorp-Projects/Floorp-Updates/actions/workflows/daylight-updates.yml/dispatches",
        ))
        self.assertEqual(kwargs["body"], b'{"ref":"main"}')
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer secret")
        self.assertNotIn("inputs", kwargs["body"].decode())

        for token, status in (("", 204), ("secret", 403)):
            with self.subTest(token=bool(token), status=status):
                code, connections = execute_inline(dispatch, {"UPDATE_SERVER_TOKEN": token}, status=status)
                self.assertNotEqual(code, 0)
                self.assertEqual(bool(connections), bool(token))

    def test_signal_workflow_separates_untrusted_verification_from_token_dispatch(self):
        path = Path(__file__).resolve().parents[1] / "workflows/daylight-feed-signal.yml"
        workflow = path.read_text()
        self.assertIn("workflow_run:", workflow)
        self.assertIn('workflows: ["Deliver approved Daylight prerelease"]', workflow)
        self.assertIn("types: [completed]", workflow)
        self.assertIn("branches: [main]", workflow)
        self.assertNotIn("actions/checkout", workflow)
        self.assertNotIn("workflow_dispatch", workflow)
        self.assertIn("github.event.workflow_run.event == 'schedule'", workflow)
        self.assertIn("github.event.workflow_run.conclusion == 'success'", workflow)
        self.assertIn("github.event.workflow_run.workflow_id == 461347241", workflow)
        self.assertIn("github.event.workflow_run.path == '.github/workflows/daylight-deliver.yml'", workflow)
        self.assertIn("github.event.workflow_run.repository.id == 437505831", workflow)
        self.assertIn("github.event.workflow_run.head_repository.id == 437505831", workflow)
        self.assertIn("github.event.workflow_run.head_branch == 'main'", workflow)
        self.assertIn("github.event.workflow_run.run_attempt == 1", workflow)
        self.assertIn("github.ref_protected", workflow)
        self.assertIn("/repos/Floorp-Projects/Floorp/actions/runs/", workflow)
        self.assertIn("/artifacts?per_page=100", workflow)
        self.assertIn("daylight-feed-proof-v1-", workflow)
        self.assertIn("UPDATE_SERVER_TOKEN", workflow)
        self.assertIn("/repos/Floorp-Projects/Floorp-Updates/actions/workflows/daylight-updates.yml/dispatches", workflow)
        self.assertIn('body = b\'{"ref":"main"}\'', workflow)
        verify, dispatch = workflow.split("dispatch_signal:", 1)
        self.assertNotIn("secrets.UPDATE_SERVER_TOKEN", verify)
        self.assertIn("secrets.UPDATE_SERVER_TOKEN", dispatch)
        self.assertIn("actions: read", verify)
        self.assertNotIn("actions/checkout", dispatch)


if __name__ == "__main__":
    unittest.main()
