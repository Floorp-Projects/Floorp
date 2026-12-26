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
        for name in ("windows", "approve-windows", "verify-windows"):
            match = re.search(
                rf"(?ms)^  {re.escape(name)}:\n.*?(?=^  \S[^\n]*:\n|\Z)", workflow
            )
            self.assertIsNotNone(match, name)
            jobs[name] = match.group(0)
        for name in ("approve-core", "assemble", "approve-installer"):
            self.assertNotIn(f"  {name}:\n", workflow)

        core = jobs["windows"]
        for expected in (
            "request: ${{ steps.submit.outputs.signing-request-id }}",
            "artifact: ${{ steps.core.outputs.artifact-id }}",
            "id: submit",
            "id: core",
            "GH_TOKEN: ${{ github.token }}",
            "REQUEST: ${{ steps.submit.outputs.signing-request-id }}",
            "ARTIFACT_ID: ${{ steps.core.outputs.artifact-id }}",
            'run: python3 .github/daylight/signpath.py inspect "$REQUEST" daylight-core-signing "$ARTIFACT_ID"',
        ):
            self.assertIn(expected, core)
        self.assertNotIn("SIGNPATH_APPROVER_TOKEN", core)

        def validate_environment(job):
            self.assertEqual(
                re.findall(r"(?m)^    environment:\s*(\S+)(?:\s+#.*)?$", job),
                ["daylight-signpath-approval"],
            )

        validate_environment(workflow)
        token = "SIGNPATH_APPROVER_TOKEN: ${{ secrets.SIGNPATH_APPROVER_TOKEN }}"
        approve = jobs["approve-windows"]
        self.assertIn("needs: windows", approve)
        validate_environment(approve)
        commented = approve.replace(
            "    environment: daylight-signpath-approval",
            "    # environment: daylight-signpath-approval",
        )
        with self.assertRaises(AssertionError):
            validate_environment(commented)
        second_gate = workflow.replace(
            "  verify-windows:\n    needs: approve-windows\n",
            "  verify-windows:\n    needs: approve-windows\n"
            "    environment: daylight-signpath-approval # verification gate\n",
        )
        self.assertNotEqual(second_gate, workflow)
        with self.assertRaises(AssertionError):
            validate_environment(second_gate)
        self.assertEqual(approve.count(token), 2)
        self.assertEqual(approve.count("${{ needs.windows.outputs.request }}"), 2)
        self.assertEqual(approve.count("REQUEST: ${{ needs.windows.outputs.request }}"), 2)
        self.assertEqual(approve.count("REQUEST: ${{ steps.submit.outputs.signing-request-id }}"), 3)
        for expected in (
            "id: installer",
            "name: daylight-windows-installer",
            'windows_tree.py "$RUNNER_TEMP/unsigned" daylight-core',
            "name: daylight-windows-signed",
            "path: daylight-signed/floorp-daylight-windows-x86_64.installer.exe",
        ):
            self.assertIn(expected, approve)
        self.assertNotIn("daylight-windows-core-signed", workflow)

        def parse_steps(job):
            steps = []
            for block in job.split("\n      - ")[1:]:
                first = block.splitlines()[0]
                step = {"text": block}
                if first.startswith("name: "):
                    step["name"] = first[len("name: "):]
                match = re.search(r"^\s*uses: (.+)$", block, re.M)
                if match:
                    step["uses"] = match.group(1)
                match = re.search(r"^\s+id: (\S+)$", block, re.M)
                if match:
                    step["id"] = match.group(1)
                match = re.search(r"^\s+name: (.+)$", block, re.M)
                if match:
                    step["artifact"] = match.group(1)
                match = re.search(r"^\s+REQUEST: (.+)$", block, re.M)
                if match:
                    step["request"] = match.group(1)
                lines = block.splitlines()
                for index, line in enumerate(lines):
                    stripped = line.strip()
                    if stripped == "run: |":
                        indent = len(line) - len(line.lstrip()) + 2
                        body = []
                        for following in lines[index + 1:]:
                            if not following.strip():
                                body.append("")
                            elif len(following) - len(following.lstrip()) >= indent:
                                body.append(following.strip())
                            else:
                                break
                        while body and body[-1] == "":
                            body.pop()
                        step["run"] = "\n".join(body)
                        break
                    match = re.match(r"\s+run: (.+)$", line)
                    if match:
                        step["run"] = match.group(1)
                        break
                steps.append(step)
            return steps

        def validate_approve(job):
            steps = parse_steps(job)
            named = {step["name"]: step for step in steps if "name" in step}
            uploads = {step["artifact"]: step for step in steps if "artifact" in step}
            order = [
                "name:" + step["name"] if "name" in step else "artifact:" + step["artifact"]
                for step in steps if "name" in step or "artifact" in step
            ]
            self.assertEqual(order, [
                "name:Approve and wait for signed Daylight core",
                "name:Download signed Daylight core",
                "name:Verify unsigned Windows installer tree",
                "name:Assemble Daylight installer",
                "artifact:daylight-windows-installer",
                "name:Submit Daylight installer signing request",
                "name:Inspect the SignPath request for reviewers",
                "name:Approve and wait for signed Daylight installer",
                "name:Download signed Daylight installer",
                "artifact:daylight-windows-signed",
            ])
            core_request = "${{ needs.windows.outputs.request }}"
            installer_request = "${{ steps.submit.outputs.signing-request-id }}"
            for name, command in (
                ("Approve and wait for signed Daylight core",
                 'python3 .github/daylight/signpath.py approve "$REQUEST" daylight-core-signing "$ARTIFACT_ID"'),
                ("Download signed Daylight core",
                 'python3 .github/daylight/signpath.py download "$REQUEST" daylight-core setup.exe core/floorp-daylight.exe core/updater.exe'),
            ):
                self.assertEqual(named[name]["request"], core_request)
                self.assertEqual(named[name]["run"], command)
            self.assertIn("ARTIFACT_ID: ${{ needs.windows.outputs.artifact }}",
                          named["Approve and wait for signed Daylight core"]["text"])
            self.assertIn("GH_TOKEN: ${{ github.token }}",
                          named["Approve and wait for signed Daylight core"]["text"])
            self.assertEqual(
                named["Verify unsigned Windows installer tree"]["run"],
                'python3 .github/daylight/check.py unpack "$ARTIFACT" "$DIGEST" windows',
            )
            self.assertEqual(
                named["Assemble Daylight installer"]["run"],
                "\n".join((
                    "set -euo pipefail",
                    'python3 .github/daylight/windows_tree.py "$RUNNER_TEMP/unsigned" daylight-core',
                    "python3 .github/daylight/check.py product daylight-core windows",
                    '(cd daylight-core && 7z a -t7z "$RUNNER_TEMP/app.7z" . -mx=9)',
                    'cat .github/workflows/assets/windows/7zSD.sfx .github/daylight/app.tag "$RUNNER_TEMP/app.7z" > floorp-daylight-windows-x86_64.installer.exe',
                )),
            )
            submit = named["Submit Daylight installer signing request"]
            self.assertEqual(submit["id"], "submit")
            self.assertTrue(submit["uses"].startswith("signpath/github-action-submit-signing-request@"))
            self.assertIn("artifact-configuration-slug: daylight-stub-signing", submit["text"])
            self.assertIn("github-artifact-id: ${{ steps.installer.outputs.artifact-id }}", submit["text"])
            inspect = named["Inspect the SignPath request for reviewers"]
            self.assertEqual(inspect["request"], installer_request)
            self.assertEqual(inspect["run"],
                             'python3 .github/daylight/signpath.py inspect "$REQUEST" daylight-stub-signing "$ARTIFACT_ID"')
            self.assertIn("ARTIFACT_ID: ${{ steps.installer.outputs.artifact-id }}", inspect["text"])
            self.assertIn("GH_TOKEN: ${{ github.token }}", inspect["text"])
            for name, command in (
                ("Approve and wait for signed Daylight installer",
                 'python3 .github/daylight/signpath.py approve "$REQUEST" daylight-stub-signing "$ARTIFACT_ID"'),
                ("Download signed Daylight installer",
                 'python3 .github/daylight/signpath.py download "$REQUEST" daylight-signed floorp-daylight-windows-x86_64.installer.exe'),
            ):
                self.assertEqual(named[name]["request"], installer_request)
                self.assertEqual(named[name]["run"], command)
            self.assertIn("ARTIFACT_ID: ${{ steps.installer.outputs.artifact-id }}",
                          named["Approve and wait for signed Daylight installer"]["text"])
            self.assertIn("GH_TOKEN: ${{ github.token }}",
                          named["Approve and wait for signed Daylight installer"]["text"])
            self.assertEqual(uploads["daylight-windows-installer"]["id"], "installer")
            self.assertEqual(uploads["daylight-windows-signed"]["uses"],
                             "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02")
            self.assertIn("path: daylight-signed/floorp-daylight-windows-x86_64.installer.exe",
                          uploads["daylight-windows-signed"]["text"])

        validate_approve(approve)

        def set_request(job, step_name, request):
            marker = f"\n      - name: {step_name}\n"
            start = job.index(marker)
            end = job.find("\n      - ", start + len(marker))
            if end == -1:
                end = len(job)
            block = job[start:end]
            changed, count = re.subn(r"REQUEST: \$\{\{[^\n]+\}\}", f"REQUEST: {request}", block, count=1)
            self.assertEqual(count, 1)
            return job[:start] + changed + job[end:]

        reordered = approve.replace(
            "name: Submit Daylight installer signing request", "name: __SUBMIT__"
        ).replace(
            "name: Approve and wait for signed Daylight installer",
            "name: Submit Daylight installer signing request",
        ).replace(
            "name: __SUBMIT__", "name: Approve and wait for signed Daylight installer"
        )
        with self.assertRaises(AssertionError):
            validate_approve(reordered)

        swapped = set_request(
            approve, "Approve and wait for signed Daylight core",
            "${{ steps.submit.outputs.signing-request-id }}",
        )
        swapped = set_request(
            swapped, "Approve and wait for signed Daylight installer",
            "${{ needs.windows.outputs.request }}",
        )
        with self.assertRaises(AssertionError):
            validate_approve(swapped)

        without_product_check = approve.replace(
            "          python3 .github/daylight/check.py product daylight-core windows\n", ""
        )
        self.assertNotEqual(without_product_check, approve)
        with self.assertRaises(AssertionError):
            validate_approve(without_product_check)

        extra_after_blank = approve.replace(
            "> floorp-daylight-windows-x86_64.installer.exe\n",
            "> floorp-daylight-windows-x86_64.installer.exe\n\n          echo extra\n",
        )
        self.assertNotEqual(extra_after_blank, approve)
        with self.assertRaises(AssertionError):
            validate_approve(extra_after_blank)

        verify = jobs["verify-windows"]
        self.assertIn("needs: approve-windows", verify)
        self.assertIn("needs.approve-windows.result == 'success' && inputs.mode == 'windows'", verify)
        self.assertIn("name: daylight-windows-signed", verify)
        self.assertIn("signed/floorp-daylight-windows-x86_64.installer.exe", verify)
        for mode in ("windows", "macos"):
            self.assertIn(f"needs.gate.result == 'success' && inputs.mode == '{mode}'", workflow)
