# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
from pathlib import Path
import plistlib
import re
import tempfile
import unittest
from unittest.mock import patch

import check


class Routing(unittest.TestCase):
    def test_source(self):
        run = dict(id=123, repository={"id": 437505831}, head_repository={"id": 437505831},
                   event="workflow_dispatch", head_branch="main", head_sha="a"*40,
                   path=".github/workflows/daylight-candidate.yml",
                   status="completed", conclusion="success", run_attempt=1)
        digest = "c"*64
        artifact = dict(workflow_run=dict(id=123, head_sha="a"*40), expired=False,
                        name="daylight-windows-unsigned", digest="sha256:" + digest)
        check.validate_source(run, artifact, "windows", digest)
        for change in (dict(run_attempt=2), dict(head_repository={"id": 7}),
                       dict(head_branch="beta"), dict(conclusion="cancelled"),
                       dict(path=".github/workflows/package.yml"),
                       dict(path=".github/workflows/daylight-route.yml"), dict(event="pull_request")):
            self.assertRaises(ValueError, check.validate_source, {**run, **change}, artifact, "windows", digest)
        for change in (dict(expired=True), dict(name="stable-windows-unsigned"),
                       dict(digest="sha256:" + "b"*64), dict(workflow_run=dict(id=1))):
            self.assertRaises(ValueError, check.validate_source, run, {**artifact, **change}, "windows", digest)
        for target in ("stable", "macos", "starlight"):
            self.assertRaises(ValueError, check.validate_source, run, artifact, target, digest)

    def test_initial_mac_entitlements(self):
        ent = plistlib.loads(Path(__file__).with_name("firefox.browser.xml").read_bytes())
        for key in ("com.apple.developer.web-browser.public-key-credential",
                    "com.apple.application-identifier", "com.apple.security.get-task-allow"):
            self.assertNotIn(key, ent)
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp)
            with patch("subprocess.check_output", return_value=plistlib.dumps(ent)) as display:
                check.verify_mac_entitlements(app)
                self.assertEqual([c.args[0][3] for c in display.call_args_list], ["arm64", "x86_64"])
                for call in display.call_args_list:
                    self.assertIn("--xml", call.args[0])
            for key in ("com.apple.developer.web-browser.public-key-credential",
                        "com.apple.application-identifier", "com.apple.security.get-task-allow"):
                bad = plistlib.dumps({**ent, key: True})
                for pair in ([bad, plistlib.dumps(ent)], [plistlib.dumps(ent), bad]):
                    with patch("subprocess.check_output", side_effect=pair):
                        self.assertRaises(ValueError, check.verify_mac_entitlements, app)
            (app / "embedded.provisionprofile").touch()
            self.assertRaises(ValueError, check.mac_policy, app)

    def test_windows(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app = root / "core"
            (app / "modules").mkdir(parents=True)
            (root / "setup.exe").touch()
            (app / "floorp-daylight.exe").touch()
            (app / "modules/UpdateUtils.sys.mjs").write_bytes(b"fixture")
            cert = bytes.fromhex("30820001aa")
            (app / "updater.exe").write_bytes(cert)
            (app / "application.ini").write_text(
                "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\n"
                "[AppUpdate]\nURL=https://%NORA_UPDATE_HOST%update.xml\n")
            settings = app / "update-settings.ini"
            settings.write_text("[Settings]\nACCEPTED_MAR_CHANNEL_IDS=floorp-daylight\n")
            with patch.object(check, "ROUTE", hashlib.sha256(b"fixture").hexdigest()), patch.object(
                    check, "PINS", {len(cert): hashlib.sha256(cert).hexdigest()}):
                check.validate_product(root, "windows")
                module = app / "modules/UpdateUtils.sys.mjs"
                with check.zipfile.ZipFile(app / "omni.ja", "w") as archive:
                    archive.writestr("modules/UpdateUtils.sys.mjs", module.read_bytes())
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                module.unlink()
                check.validate_product(root, "windows")
                (app / "distribution").mkdir()
                policy = app / "distribution/policies.json"
                policy.write_text(json.dumps({"policies": {"DisableAppUpdate": True}}))
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                policy.unlink()
                (app / "updater.exe").write_bytes(b"trial")
                self.assertRaises(ValueError, check.validate_product, root, "windows")
                (app / "updater.exe").write_bytes(cert)
                for value in ("floorp", "floorp-daylight,floorp", "test-floorp-daylight"):
                    settings.write_text("[Settings]\nACCEPTED_MAR_CHANNEL_IDS=" + value)
                    self.assertRaises(ValueError, check.validate_product, root, "windows")

    def test_disk_image_layout(self):
        script = Path(__file__).with_name("mac.sh").read_text()
        self.assertIn('-srcfolder "$RUNNER_TEMP/unsigned"', script)
        self.assertIn('installed="$mount/Floorp Daylight.app"', script)
        self.assertIn('spctl --assess --type execute "$installed"', script)

    def test_workflow(self):
        file = Path(__file__).resolve().parents[1] / "workflows/daylight-os-signing.yml"
        workflow = file.read_text()
        for text in ("contents: write", "secrets: inherit", "secrets.PAT", "MAR_PRIMARY",
                     "PROVISIONING_PROFILE", "publish_release", "package.yml"):
            self.assertNotIn(text, workflow)
        self.assertNotIn("secrets.", workflow.split("  windows:\n")[0])
        submissions = workflow.split("uses: signpath/github-action-submit-signing-request@")[1:]
        self.assertEqual(len(submissions), 2)
        for step, source, slug in zip(submissions, ("core", "installer"),
                                     ("daylight-core-signing", "daylight-stub-signing")):
            fields = [line.strip() for line in step.split("\n      - ", 1)[0].splitlines()]
            self.assertIn("project-slug: Floorp", fields)
            self.assertIn("signing-policy-slug: release-signing", fields)
            self.assertIn("artifact-configuration-slug: " + slug, fields)
            self.assertIn("github-artifact-id: ${{ steps." + source + ".outputs.artifact-id }}", fields)
            self.assertIn("wait-for-completion: false", fields)
        self.assertNotIn("wait-for-completion: true", workflow)
        self.assertNotIn("output-artifact-directory", workflow)
        jobs = {}
        for name in ("windows", "approve-core", "assemble", "approve-installer", "verify-windows"):
            match = re.search(
                rf"(?ms)^  {re.escape(name)}:\n.*?(?=^  \S[^\n]*:\n|\Z)", workflow
            )
            self.assertIsNotNone(match, name)
            jobs[name] = match.group(0)
        for name, config, artifact in (
            ("windows", "daylight-core-signing", "core"),
            ("assemble", "daylight-stub-signing", "installer"),
        ):
            job = jobs[name]
            self.assertIn("request: ${{ steps.submit.outputs.signing-request-id }}", job)
            self.assertIn("id: submit", job)
            self.assertIn("id: " + artifact, job)
            self.assertIn("REQUEST: ${{ steps.submit.outputs.signing-request-id }}", job)
            self.assertIn("ARTIFACT_ID: ${{ steps." + artifact + ".outputs.artifact-id }}", job)
            self.assertIn(
                f'run: python3 .github/daylight/signpath.py inspect "$REQUEST" {config} "$ARTIFACT_ID"',
                job,
            )
            self.assertNotIn("SIGNPATH_APPROVER_TOKEN", job)

        self.assertEqual(workflow.count("environment: daylight-signpath-approval"), 2)
        token = "SIGNPATH_APPROVER_TOKEN: ${{ secrets.SIGNPATH_APPROVER_TOKEN }}"
        self.assertEqual(workflow.count(token), 2)
        for name, source, config, directory, artifact, path in (
            ("approve-core", "windows", "daylight-core-signing", "daylight-core",
             "daylight-windows-core-signed", "daylight-core/"),
            ("approve-installer", "assemble", "daylight-stub-signing", "daylight-signed",
             "daylight-windows-signed", "daylight-signed/floorp-daylight-windows-x86_64.installer.exe"),
        ):
            job = jobs[name]
            self.assertIn(f"needs: {source}", job)
            self.assertIn("environment: daylight-signpath-approval", job)
            self.assertEqual(job.count(token), 1)
            self.assertEqual(job.count("${{ needs." + source + ".outputs.request }}"), 2)
            self.assertIn(f'python3 .github/daylight/signpath.py approve "$REQUEST" {config}', job)
            self.assertIn(f'python3 .github/daylight/signpath.py download "$REQUEST" {directory}', job)
            self.assertIn(f"name: {artifact}", job)
            self.assertIn(f"path: {path}", job)
        self.assertIn("needs: approve-core", jobs["assemble"])
        self.assertIn("needs.approve-core.result == 'success' && inputs.mode == 'windows'", jobs["assemble"])
        self.assertIn("name: daylight-windows-core-signed", jobs["assemble"])
        self.assertIn("windows_tree.py \"$RUNNER_TEMP/unsigned\" daylight-core", jobs["assemble"])
        self.assertIn("needs: approve-installer", jobs["verify-windows"])
        self.assertIn("needs.approve-installer.result == 'success' && inputs.mode == 'windows'", jobs["verify-windows"])
        self.assertIn("name: daylight-windows-signed", jobs["verify-windows"])
        self.assertIn("signed/floorp-daylight-windows-x86_64.installer.exe", jobs["verify-windows"])
        for mode in ("windows", "macos"):
            self.assertIn(f"needs.gate.result == 'success' && inputs.mode == '{mode}'", workflow)
