# SPDX-License-Identifier: MPL-2.0
import base64
import hashlib
import json
import lzma
import os
from pathlib import Path
import shutil
import struct
import tempfile
import unittest
from unittest.mock import patch

import cycle
import delivery as d
import fortnight as release
import update_feed


def mar(content):
    entry = struct.pack(">III", 128, len(content), 420) + b"file\0"
    index = 128 + len(content)
    header = struct.pack(">4sIQIIII", b"MAR1", index, index + len(entry) + 4, 0, 1, 104, 1)
    return (header + (b"floorp-daylight\x00" + d.full_mar.PIN["version"].encode() + b"\0").ljust(96, b"\0") + content
            + struct.pack(">I", len(entry)) + entry)


def mar_archive(entries, signed=False):
    start = 520 if signed else 128
    content = []
    rows = []
    offset = start
    for name, data in entries:
        compressed = lzma.compress(data)
        rows.append(struct.pack(">III", offset, len(compressed), 420) + name.encode() + b"\0")
        content.append(compressed)
        offset += len(compressed)
    index = offset
    index_data = b"".join(rows)
    size = index + 4 + len(index_data)
    product = (b"floorp-daylight\x00" + d.full_mar.PIN["version"].encode() + b"\0").ljust(96, b"\0")
    additional = struct.pack(">III", 1, 104, 1) + product
    if signed:
        header = struct.pack(">4sIQIII", b"MAR1", index, size, 1, 2, 384) + bytes(384) + additional
    else:
        header = struct.pack(">4sIQIIII", b"MAR1", index, size, 0, 1, 104, 1) + product
    return header + b"".join(content) + struct.pack(">I", len(index_data)) + index_data


CONSTANTS_PATH = "noraneko-candidate/resource/modules/NoranekoConstants.sys.mjs"


def generated_constants(machine, buildid2):
    return (
        "//#region ../../browser-features/modules/modules/NoranekoConstants.sys.mts\n"
        "const NoranekoConstants = Object.freeze({\n"
        f"\tversion2: \"{machine}\",\n"
        f"\tbuildID2: \"{buildid2}\"\n"
        "});\n"
        "//#endregion\n"
        "export { NoranekoConstants };\n"
    ).encode()


def product_mar(target, machine, build, buildid2, signed=False, constants=None):
    prefix = "Contents/Resources/" if target == "mac" else ""
    constant_machine, constant_buildid2 = constants or (machine, buildid2)
    ini = (
        "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\n"
        f"Version={d.full_mar.PIN['version']}\nBuildID={build}\n"
    ).encode()
    metadata = json.dumps({
        "flavor": "daylight",
        "geckoVersion": d.full_mar.PIN["version"],
        "displayVersion": "Floorp Daylight Snapshot 2026-12-19",
        "machineVersion": machine,
        "snapshotSequence": machine.rsplit(".", 1)[1],
    }).encode()
    return mar_archive([
        (prefix + "application.ini", ini),
        (prefix + "daylight-version.json", metadata),
        (prefix + "browser/buildid2", buildid2.encode()),
        (prefix + CONSTANTS_PATH, generated_constants(constant_machine, constant_buildid2)),
    ], signed)


def insert_signature(data):
    return data[:28] + bytes(384) + data[28:]


class Cycle(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.version = "12.21.6-daylight.2"
        self.last = dict(id=1, tag_name="v12.21.6-daylight.1")
        self.run = dict(id=42, repository=dict(id=437505831), head_repository=dict(id=437505831),
                        head_sha="a"*40, event="schedule", path=cycle.WORKFLOW, run_attempt=1,
                        head_branch="main", status="completed", conclusion="success")
        self.artifact = dict(id=8, digest="sha256:"+"b"*64)
        self.enterContext(patch.dict(os.environ, dict(EXECUTOR=d.sha(b"a"*40), REVISION="a"*40,
            RECEIPT_REPO="fixture", RECEIPT_READER="fixture", GH_TOKEN="fixture")))
        build_ids = dict(linux="20261219060000", windows="20261219060100", mac="20261219060200")
        build_id2 = {k: "019afa12-3456-7123-8123-01234567890" + str(i)
                     for i, k in enumerate(d.full_mar.FILES, 1)}
        for name in release.FILES:
            target = next((k for k in d.full_mar.FILES if name == f"floorp-daylight-{k}-full.mar"), None)
            if target is None:
                (self.root / name).write_bytes(mar(name.encode()))
            else:
                (self.root / name).write_bytes(product_mar(target, self.version, build_ids[target], build_id2[target]))
        meta = dict(channel="daylight", commit="a"*40, product=dict(product_commit="a"*40, sequence="2"),
                    sources={k: dict(run=42, machineVersion=self.version, buildID=build_ids[k],
                                     geckoVersion=d.full_mar.PIN["version"], displayVersion="Floorp Daylight Snapshot 2026-12-19",
                                     buildID2=build_id2[k])
                             for k in d.full_mar.FILES})
        (self.root / d.METADATA).write_bytes(d.canonical(meta))

    def test_number(self):
        self.assertEqual(cycle.sequence(self.last["tag_name"], "12.21.6"), "2")
        self.assertEqual(cycle.sequence(self.last["tag_name"], "12.21.7"), "1")
        for tag in ("v12.21.6-daylight.65535", "v12.21.7-daylight.2", "v12.21.6"):
            with self.assertRaises(ValueError):
                cycle.sequence(tag, "12.21.6")

    def test_producer(self):
        cycle.validate_run(self.run, 42, "a"*40, finished=True)
        for k, v in dict(run_attempt=2, event="workflow_dispatch", path="other", id=7,
                         conclusion="failure", head_branch="test", head_sha="b"*40).items():
            with self.assertRaises(ValueError):
                cycle.validate_run(self.run | {k: v}, 42, "a"*40, finished=True)

    def test_binding(self):
        def request():
            return d.request(self.root, self.version, 1, self.run, self.artifact)
        first = request()
        self.assertEqual(first, request())
        for name in release.FILES:
            p = self.root / name
            raw = p.read_bytes()
            p.write_bytes(mar(b"changed"))
            self.assertNotEqual(first, request())
            p.write_bytes(raw)
        self.artifact["id"] += 1
        self.assertNotEqual(first, request())
        self.run["id"] += 1
        with self.assertRaises(ValueError):
            request()

    def test_mar(self):
        raw = mar(b"test")
        data = d.preimage(raw)
        self.assertEqual(struct.unpack_from(">IQIII", data, 4), (524, len(raw)+392, 1, 2, 384))
        self.assertEqual(struct.unpack_from(">I", data, 144)[0], 520)
        for bad in (raw[:-1], raw.replace(b"daylight", b"anything"), raw[:136]+bytes(4)+raw[140:]):
            with self.assertRaises(ValueError):
                d.preimage(bad)
        with self.assertRaises(ValueError):
            d.assemble(data, base64.b64encode(bytes(384)))

    def test_receipt(self):
        key = "c"*64
        item = dict(head_sha="a"*40, app=dict(id=15368), name="daylight-mar-"+key,
                    conclusion="success", status="completed", external_id="7",
                    output=dict(summary=json.dumps(dict(request=key, actor="73892113", run="7"))))
        with patch.object(cycle.subprocess, "check_output") as read:
            read.return_value = d.canonical(dict(total_count=0, check_runs=[]))
            self.assertIsNone(cycle.receipt(key))
            read.return_value = d.canonical(dict(total_count=1, check_runs=[item]))
            self.assertEqual(cycle.receipt(key)["run"], "7")
            for k, v in dict(external_id="8", app=dict(id=1), conclusion="failure").items():
                read.return_value = d.canonical(dict(total_count=1, check_runs=[item | {k: v}]))
                with self.assertRaises(ValueError):
                    cycle.receipt(key)

    def test_resume(self):
        drafts = []
        def create(args, input, **kwargs):
            draft = json.loads(input)
            self.assertEqual(draft["make_latest"], "false")
            drafts.append(dict(draft, id=5, assets=[]))
            return d.canonical(drafts[0])

        def upload(method, url, stream, headers):
            name = url.split("=")[1]
            raw = stream.read()
            assets = drafts[0]["assets"]
            assets.append(dict(name=name, state="uploaded", size=len(raw), id=len(assets)+1,
                               digest="sha256:"+d.sha(raw)))
            if len(assets) == 1:
                raise TimeoutError

        self.enterContext(patch.object(release, "api", lambda p: drafts if "?" in p else drafts[0]))
        self.enterContext(patch.object(d.subprocess, "check_output", create))
        conn = self.enterContext(patch.object(d.http.client, "HTTPSConnection")).return_value
        conn.request.side_effect = upload
        conn.getresponse.return_value.status = 201
        feed = update_feed.build(json.loads((self.root / d.METADATA).read_bytes()),
                                 "v" + self.version, self.root)
        args = (self.last, "v"+self.version, "a"*40, "b"*64, self.root, feed)
        with self.assertRaises(TimeoutError):
            d.stage(*args)
        plan = d.stage(*args)
        self.assertEqual(len(drafts), 1)
        self.assertEqual(len(plan["files"]), 7)
        self.assertIn(release.FEED_ASSET, plan["files"])
        self.assertEqual(conn.request.call_count, 7)
        drafts[0]["assets"][0]["size"] += 1
        with self.assertRaises(ValueError):
            d.stage(*args)
        self.assertEqual(conn.request.call_count, 7)

    def test_boundary_and_failed_reservation(self):
        due = d.datetime(2027, 1, 2, 6, 5, 10, tzinfo=d.timezone.utc)
        run = self.run | dict(created_at=due.isoformat())
        self.enterContext(patch.object(release, "previous", return_value=(self.last, due)))
        clock = self.enterContext(patch.object(cycle, "datetime", wraps=d.datetime))
        self.enterContext(patch.object(cycle, "current", return_value=run))
        preflight = self.enterContext(patch.object(release, "preflight"))
        emit = self.enterContext(patch.object(cycle, "emit"))
        api = self.enterContext(patch.object(release, "api"))
        self.enterContext(patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch",
                                    GITHUB_RUN_ID="42"))
        clock.now.return_value = due
        cycle.plan()
        os.environ["GITHUB_EVENT_NAME"] = "schedule"
        clock.now.return_value = due.replace(second=9)
        cycle.plan()
        api.assert_not_called()
        emit.assert_not_called()
        clock.now.return_value = due
        api.return_value = dict(total_count=0, workflow_runs=[])
        cycle.plan()
        emit.assert_called_once()
        preflight.assert_called_once()
        api.side_effect = [dict(total_count=1, workflow_runs=[run | dict(id=41, conclusion="failure")]),
                           dict(total_count=1, jobs=[dict(name="reserve", conclusion="success")])]
        cycle.plan()
        emit.assert_called_once()
        preflight.assert_called_once()

    def test_long_inactive_history(self):
        due = d.datetime(2027, 1, 2, tzinfo=d.timezone.utc)
        items = [dict(id=n, created_at=due.isoformat()) for n in range(101, 202)]
        inactive = dict(total_count=1, jobs=[dict(name="reserve", conclusion="skipped")])
        reserved = dict(total_count=1, jobs=[dict(name="reserve", conclusion="success")])
        pages = [dict(total_count=101, workflow_runs=items[:100]),
                 dict(total_count=101, workflow_runs=items[100:])]
        with patch.dict(os.environ, GITHUB_RUN_ID="99"), patch.object(release, "api") as api:
            api.side_effect = pages + [inactive]*100 + [reserved]
            self.assertEqual(cycle.previous_build(due), items[-1])
            self.assertTrue(api.call_args_list[1].args[0].endswith("&page=2"))
            api.side_effect = pages + [inactive]*99 + [reserved]*2
            with self.assertRaisesRegex(ValueError, "Multiple cycles"):
                cycle.previous_build(due)

    def test_immutable_reconciliation(self):
        files = d.inventory(self.root)
        commit = "a"*40
        published = dict(id=11, name="Floorp Daylight "+self.version,
                         body=d.release_notes("c"*64, commit, files), tag_name="v"+self.version,
                         target_commitish=commit, assets=[
                             dict(id=i, name=name, size=size, digest=digest, state="uploaded")
                             for i, (name, (size, digest)) in enumerate(files.items(), 1)])
        published.update(draft=False, prerelease=True, immutable=True)
        prior = dict(self.last, prerelease=True, immutable=True)
        plan = release.proposal(prior, published, published=True)
        producer = self.run | dict(path=".github/workflows/daylight-deliver.yml")
        item = dict(id=99, expired=False, workflow_run=producer)
        fixtures = {"actions/artifacts?name=daylight-plan-11&per_page=100":
                    dict(total_count=1, artifacts=[item]), "actions/runs/42": producer,
                    "releases/1": prior, "releases/tags/v"+self.version: published,
                    "git/ref/tags/v"+self.version: {"object": {"sha": commit}}}
        folder = self.root / "review-99"
        folder.mkdir()
        (folder / "plan.json").write_bytes(d.canonical(plan))
        due = d.datetime.now(d.timezone.utc) + d.timedelta(hours=335)
        with patch.object(release, "api", side_effect=fixtures.__getitem__), \
                patch.object(cycle, "exact", return_value=item), patch.object(d.full_mar, "extract"), \
                patch.object(release, "previous", return_value=(published, due)), \
                patch.object(release, "stable", return_value=(12,)):
            self.assertEqual(d.lookup(self.root), {"recovery": None, "proof_state": "none"})
            feed = update_feed.build(json.loads((self.root / d.METADATA).read_bytes()),
                                     "v" + self.version, self.root)
            (folder / "plan.json").write_bytes(d.canonical(d.plan_record(plan, feed)))
            self.assertEqual(d.lookup(self.root), {"recovery": None, "proof_state": "unapproved"})
            (folder / "plan.json").write_bytes(d.canonical(plan))
            body = published["body"]
            published["body"] = "changed"
            with self.assertRaises(ValueError):
                d.lookup(self.root)
            published["body"] = body
            published["assets"][0]["id"] += 1
            with self.assertRaises(ValueError):
                d.lookup(self.root)


    def test_prepare_draft_records_the_exact_approved_update_feed(self):
        key = d.sha(d.request(self.root, self.version, 1, self.run, self.artifact))
        (self.root / "receipt.json").write_text(json.dumps(dict(
            request=key, signatures={target: "signature" for target in d.full_mar.FILES})))
        output = self.root / "github-output"
        output.write_text("")
        payload = self.root / "payload"

        def extract(_artifact, _run, names, root):
            root.mkdir(parents=True, exist_ok=True)
            for name in names:
                shutil.copy2(self.root / name, root / name)

        plan = {"release": 11, "previous": 1, "tag": "v" + self.version}
        env = dict(REQUEST_ID=key, GITHUB_SHA="f" * 40, GITHUB_OUTPUT=str(output))
        with patch.dict(os.environ, env), \
                patch.object(d, "lookup", return_value=(self.last, self.run, self.artifact, key)), \
                patch.object(d.full_mar, "extract", side_effect=extract), \
                patch.object(d, "assemble", side_effect=lambda data, _signature: insert_signature(data)), \
                patch.object(release, "preflight"), \
                patch.object(d, "stage", return_value=plan) as stage:
            d.prepare_draft(self.root)
        self.assertTrue(payload.joinpath(d.METADATA).is_file())
        stage.assert_called_once()
        record = json.loads((self.root / "plan.json").read_bytes())
        stored_plan, feed = d.split_plan_record(record)
        self.assertEqual(stored_plan, plan)
        self.assertEqual(set(feed["endpoints"]), set(update_feed.ENDPOINTS))
        update_feed.validate(feed)
        windows = feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]
        offer = update_feed.parse_offer(windows["xml"].encode())
        signed = payload.joinpath("floorp-daylight-windows-full.mar").read_bytes()
        self.assertEqual(offer["appVersion"], d.full_mar.PIN["version"])
        self.assertEqual(offer["platformVersion"], d.full_mar.PIN["version"])
        self.assertEqual(offer["patchHash"], hashlib.sha512(signed).hexdigest())
        self.assertEqual(offer["patchSize"], str(len(signed)))
        self.assertIn("release=11", output.read_text())

    def test_prepare_draft_rejects_signed_mar_metadata_drift(self):
        key = d.sha(d.request(self.root, self.version, 1, self.run, self.artifact))
        signatures = {target: "signature" for target in d.full_mar.FILES}
        (self.root / "receipt.json").write_text(json.dumps(dict(request=key, signatures=signatures)))
        output = self.root / "github-output"
        output.write_text("")

        def extract(_artifact, _run, names, root):
            root.mkdir(parents=True, exist_ok=True)
            for name in names:
                shutil.copy2(self.root / name, root / name)

        targets = iter(signatures)
        row = json.loads((self.root / d.METADATA).read_bytes())["sources"]["linux"]

        def assemble_wrong(data, _signature):
            target = next(targets)
            if target == "linux":
                return product_mar("linux", "12.21.6-daylight.3", row["buildID"], row["buildID2"], signed=True)
            return insert_signature(data)

        env = dict(REQUEST_ID=key, GITHUB_SHA="f" * 40, GITHUB_OUTPUT=str(output))
        with patch.dict(os.environ, env), \
                patch.object(d, "lookup", return_value=(self.last, self.run, self.artifact, key)), \
                patch.object(d.full_mar, "extract", side_effect=extract), \
                patch.object(d, "assemble", side_effect=assemble_wrong), \
                patch.object(release, "preflight"), \
                patch.object(d, "stage", return_value={"release": 11, "previous": 1, "tag": "v" + self.version}) as stage:
            with self.assertRaisesRegex(ValueError, "MAR metadata"):
                d.prepare_draft(self.root)
        stage.assert_not_called()

    def assert_signed_generated_identity_drift(self, constants):
        key = d.sha(d.request(self.root, self.version, 1, self.run, self.artifact))
        signatures = {target: "signature" for target in d.full_mar.FILES}
        (self.root / "receipt.json").write_text(json.dumps(dict(request=key, signatures=signatures)))
        output = self.root / "github-output"
        output.write_text("")

        def extract(_artifact, _run, names, root):
            root.mkdir(parents=True, exist_ok=True)
            for name in names:
                shutil.copy2(self.root / name, root / name)

        targets = iter(signatures)
        row = json.loads((self.root / d.METADATA).read_bytes())["sources"]["linux"]

        def assemble_wrong(data, _signature):
            target = next(targets)
            if target == "linux":
                return product_mar(
                    "linux",
                    row["machineVersion"],
                    row["buildID"],
                    row["buildID2"],
                    signed=True,
                    constants=constants,
                )
            return insert_signature(data)

        env = dict(REQUEST_ID=key, GITHUB_SHA="f" * 40, GITHUB_OUTPUT=str(output))
        with patch.dict(os.environ, env), \
                patch.object(d, "lookup", return_value=(self.last, self.run, self.artifact, key)), \
                patch.object(d.full_mar, "extract", side_effect=extract), \
                patch.object(d, "assemble", side_effect=assemble_wrong), \
                patch.object(release, "preflight"), \
                patch.object(d, "stage", return_value={"release": 11, "previous": 1, "tag": "v" + self.version}) as stage:
            with self.assertRaisesRegex(ValueError, "Generated Daylight identity mismatch"):
                d.prepare_draft(self.root)
        stage.assert_not_called()

    def test_prepare_draft_rejects_signed_mar_generated_identity_drift(self):
        row = json.loads((self.root / d.METADATA).read_bytes())["sources"]["linux"]
        self.assert_signed_generated_identity_drift(("12.21.6-daylight.3", row["buildID2"]))

    def test_prepare_draft_rejects_signed_mar_generated_buildid2_drift(self):
        row = json.loads((self.root / d.METADATA).read_bytes())["sources"]["linux"]
        self.assert_signed_generated_identity_drift((row["machineVersion"], "019afa12-3456-7123-8123-0123456789ac"))

    def test_release_notes_do_not_claim_manual_only_distribution(self):
        notes = d.release_notes("a" * 64, "b" * 40, {})
        self.assertNotIn("Manual downloads only", notes)
        self.assertIn("verified compatible signed MARs", notes)

    def test_delivery_record_wrapper_accepts_legacy_and_rejects_drift(self):
        plan = {"release": 11, "tag": "v" + self.version}
        feed = {"schema": "floorp-daylight-update-feed-v1", "endpoints": {}}
        packed = d.plan_record(plan, feed)
        self.assertEqual(d.split_plan_record(packed), (plan, feed))
        self.assertEqual(d.split_plan_record(plan), (plan, None))
        for other in (
            packed | {"extra": True},
            packed | {"schema": "other"},
            packed | {"release_plan": None},
            packed | {"update_feed": None},
        ):
            with self.subTest(other=other), self.assertRaises(ValueError):
                d.split_plan_record(other)

    def test_feed_preflight_requires_current_main_and_stable_priority(self):
        head = "f" * 40
        workflows = (
            "actions/workflows/package_and_publish_release.yml/runs?exclude_pull_requests=true&per_page=100",
            "actions/workflows/publish_release.yml/runs?exclude_pull_requests=true&per_page=100",
            "actions/workflows/package.yml/runs?exclude_pull_requests=true&per_page=100",
        )

        def fixture(path, active=False):
            if path == "branches/main":
                return {"commit": {"sha": head}}
            if "status=" in path:
                self.assertIn(path.split("?", 1)[0] + "?exclude_pull_requests=true&per_page=100", workflows)
                return {"workflow_runs": []}
            self.assertIn(path, workflows)
            return {"workflow_runs": [{"status": "in_progress" if active and path == workflows[0] else "completed"}]}

        env = dict(
            GITHUB_SHA=head,
            GITHUB_REPOSITORY="Floorp-Projects/Floorp",
            GITHUB_REPOSITORY_ID="437505831",
            GITHUB_REF="refs/heads/main",
            GITHUB_REF_PROTECTED="true",
            GITHUB_EVENT_NAME="schedule",
            GITHUB_RUN_ATTEMPT="1",
            GITHUB_WORKFLOW_REF="Floorp-Projects/Floorp/.github/workflows/daylight-deliver.yml@refs/heads/main",
        )
        with patch.dict(os.environ, env, clear=True), patch.object(release, "api", side_effect=fixture) as api:
            d.feed_preflight()
            self.assertEqual(api.call_count, 19)
        with patch.dict(os.environ, env, clear=True), patch.object(release, "api", side_effect=lambda path: fixture(path, active=True)):
            with self.assertRaisesRegex(ValueError, "Stable has priority"):
                d.feed_preflight()
        with patch.dict(os.environ, env | {"GITHUB_SHA": "0" * 40}, clear=True), patch.object(release, "api", side_effect=fixture):
            with self.assertRaisesRegex(ValueError, "Stale workflow revision"):
                d.feed_preflight()
        for key, value in (("GITHUB_EVENT_NAME", "workflow_dispatch"), ("GITHUB_RUN_ATTEMPT", "2"),
                           ("GITHUB_REF_PROTECTED", "false")):
            with self.subTest(key=key), patch.dict(os.environ, env | {key: value}, clear=True), \
                    patch.object(release, "api", side_effect=fixture):
                with self.assertRaisesRegex(ValueError, "Protected schedule only"):
                    d.feed_preflight()

    def test_feed_preflight_finds_active_stable_runs_outside_the_recent_page(self):
        head = "f" * 40
        env = dict(
            GITHUB_SHA=head,
            GITHUB_REPOSITORY="Floorp-Projects/Floorp",
            GITHUB_REPOSITORY_ID="437505831",
            GITHUB_REF="refs/heads/main",
            GITHUB_REF_PROTECTED="true",
            GITHUB_EVENT_NAME="schedule",
            GITHUB_RUN_ATTEMPT="1",
            GITHUB_WORKFLOW_REF="Floorp-Projects/Floorp/.github/workflows/daylight-deliver.yml@refs/heads/main",
        )

        def fixture(path):
            if path == "branches/main":
                return {"commit": {"sha": head}}
            if "status=queued" in path:
                return {"workflow_runs": [{"status": "queued"}]}
            return {"workflow_runs": [{"status": "completed"}] * 100}

        with patch.dict(os.environ, env, clear=True), patch.object(release, "api", side_effect=fixture):
            with self.assertRaisesRegex(ValueError, "Stable has priority"):
                d.feed_preflight()

    def test_update_feed_setup_documentation(self):
        readme = " ".join((Path(__file__).resolve().parent / "README.md").read_text().split())
        self.assertIn("Do not add required reviewers", readme)
        self.assertIn("Do not configure `DAYLIGHT_UPDATES_CLIENT_ID`", readme)
        self.assertIn("extra OIDC trust or a long-lived Floorp-Updates writer token", readme)
        self.assertIn("actions/upload-artifact` v7.0.2", readme)
        self.assertIn("cf430e030ddbb5b0abf93d22962f4752f3646cd9", readme)
        self.assertIn("`archive: false`", readme)
        self.assertIn("artifact-digest` SHA-256", readme)
        self.assertIn("Signal approved", readme)
        self.assertIn("Daylight update feed** workflow", readme)
        self.assertIn("workflow ID `461347241`", readme)
        self.assertIn("UPDATE_SERVER_TOKEN", readme)
        self.assertIn("/repos/Floorp-Projects/Floorp-Updates/actions/workflows/daylight-updates.yml/dispatches", readme)
        self.assertIn('body `{"ref":"main"}` and no inputs', readme)
        self.assertIn("cannot safely enumerate repository secret metadata", readme)
        self.assertIn("missing or denied token fails the separate signal workflow", readme)
        self.assertIn("Never place signing or receipt secrets", readme)
        self.assertIn("`proof_state=missing` and `proof_state=expired`", readme)
        self.assertIn("Six-only historical or manual releases are not backfilled", readme)
        self.assertIn("24-hour record window", readme)
        self.assertIn("must not invent Linux aarch64", readme)
        self.assertIn("UUIDv7", readme)
        self.assertIn("SHA-512 hash", readme)
        self.assertIn("Stable package or publication", readme)

    def test_workflow_routing(self):
        folder = Path(__file__).resolve().parents[1] / "workflows"
        prepare = (folder / "daylight-cycle.yml").read_text()
        deliver = (folder / "daylight-deliver.yml").read_text()
        self.assertIn("if: github.event_name == 'schedule' && needs.plan.outputs.sequence != ''", prepare)
        self.assertIn("needs: [plan, reserve]", prepare)
        self.assertIn("platform: [windows, linux, macos]", prepare)
        self.assertIn("target: ${{ matrix.platform }}", prepare)
        self.assertNotIn("contents: write", prepare)
        self.assertNotIn("workflow_dispatch", deliver)
        self.assertIn("update_recovery: ${{ steps.lookup.outputs.update_recovery }}", deliver)
        self.assertIn("published: ${{ steps.publish_release.outputs.published }}", deliver)
        self.assertIn("id: publish_release", deliver)
        self.assertIn("if: steps.receipt.outputs.ready == 'true'", deliver)
        self.assertIn("feed_check:", deliver)
        self.assertIn("publish_proof:", deliver)
        self.assertIn("needs.publish.outputs.published == 'true'", deliver)
        self.assertIn("environment: daylight-update-feed", deliver)
        self.assertIn("python3 -B .github/daylight/delivery.py proof", deliver)
        self.assertIn("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9", deliver)
        self.assertIn("archive: false", deliver)
        upload = deliver.split("id: proof_upload", 1)[1].split("name: Verify raw proof artifact digest", 1)[0]
        self.assertNotIn("\n          name:", upload)
        self.assertIn("DIGEST: ${{ steps.proof_upload.outputs.artifact-digest }}", deliver)
        reader = deliver.split("id: reader", 1)[1].split("id: receipt", 1)[0]
        self.assertNotIn("permission-contents", reader)
        self.assertNotIn("id: updates_writer", deliver)
        self.assertNotIn("DAYLIGHT_UPDATES_CLIENT_ID", deliver)
        self.assertNotIn("DAYLIGHT_UPDATES_WRITE_TOKEN", deliver)
        self.assertNotIn("permission-contents: write", deliver)
        proof = deliver.split("publish_proof:", 1)[1]
        self.assertNotIn("id-token: write", proof)
        self.assertNotIn("\n      contents: write", proof)
        self.assertNotIn("python3 -B -m unittest discover", proof)
        for name in ("candidate", "os-signing"):
            called = (folder / f"daylight-{name}.yml").read_text()
            self.assertIn("github.workflow_ref == 'Floorp-Projects/Floorp/" +
                          cycle.WORKFLOW + "@refs/heads/main'", called)
        for target in ("macos", "windows"):
            self.assertIn(f"mode: {target}", prepare)
            self.assertIn("artifact: ${{ needs.pins.outputs." + target + " }}", prepare)
            self.assertIn("sha256: ${{ needs.pins.outputs." + target + "_sha }}", prepare)
        self.assertIn("SIGNPATH_APPROVER_TOKEN: ${{ secrets.SIGNPATH_APPROVER_TOKEN }}", prepare)
        beta = (folder / "daylight-beta.yml").read_text()
        self.assertIn("contents: read", beta)
        self.assertIn("contents: write", beta)
        self.assertIn("pull-requests: write", beta)
        self.assertNotIn("actions: write", beta)
        self.assertIn("--draft", beta)
        self.assertNotIn("gh workflow run", beta)
        self.assertNotIn("gh run list", beta)
        self.assertIn("ls-remote --refs --exit-code", beta)
        self.assertIn("push --porcelain", beta)
        self.assertIn("[new branch]", beta)
        proposed = beta.split('Run read-only checks on the proposed lock', 1)[1].split('uses: actions/upload-artifact', 1)[0]
        for command in (
            "python3 -B -m unittest discover -s .github/daylight",
            "bash -n .github/daylight/mac.sh",
            "bash -n .github/daylight/build.sh",
            "bash .github/daylight/test_mac.sh",
            "bash -n .github/daylight/universal.sh",
            "bash -n .github/daylight/inject.sh",
        ):
            self.assertIn(command, proposed)
        handoff = beta.split('Reproduce and validate the exact handoff', 1)[1].split('Commit only the Daylight Beta lock', 1)[0]
        self.assertIn('beta.py verify "$RUNNER_TEMP/previous-beta.json"', handoff)
        resumed = beta.split('validate_proposal_head() {', 1)[1].split('closed_unmerged=', 1)[0]
        self.assertIn("headRefOid", resumed)
        self.assertIn("isDraft", resumed)
        self.assertIn("git diff --name-only --no-renames", resumed)
        self.assertNotIn("gh run list", resumed)
        self.assertNotIn("gh workflow run", resumed)
        self.assertNotIn("git push", resumed)
        self.assertNotIn("secrets.", beta)
        for script in ("build.sh", "universal.sh"):
            self.assertIn('beta.py" apply', (folder.parent / "daylight" / script).read_text())
        tests = (folder / "daylight-os-tests.yml").read_text()
        self.assertIn("workflow_dispatch", tests)
        self.assertIn("merge_group:\n    types: [checks_requested]", tests)
        self.assertIn("daylight-beta.yml", tests)
        self.assertIn("daylight-feed-signal.yml", tests)
        self.assertIn("tools/src/experimental_candidate.ts", tests)
        self.assertIn("tools/src/experimental_candidate.test.ts", tests)
        self.assertIn("beta.py verify", tests)
        review = tests.split("beta-review:", 1)[1]
        unchanged = review.index('if cmp -s "$path" "$RUNNER_TEMP/previous.json"; then')
        verify = review.index('python3 -B .github/daylight/beta.py verify "$RUNNER_TEMP/previous.json"')
        self.assertLess(unchanged, verify)
        self.assertIn("Daylight Beta lock is unchanged", review)
