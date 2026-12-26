# SPDX-License-Identifier: MPL-2.0
"""Exercise the signing gates without GitHub, Apple or SignPath credentials."""

import hashlib
import io
import json
import os
import plistlib
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import check
import mac

import native


class Admission(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.enterContext(
            patch.dict(os.environ, RUNNER_TEMP=tmp.name, GITHUB_SHA="a" * 40)
        )

    def test_fetch(self):
        pin = check.candidate()
        windows = pin["inputs"]["windows"]
        digest = windows["digest"][7:]
        run = {
            "id": windows["run"],
            "repository": {"id": 437505831},
            "head_repository": {"id": 437505831},
            "event": "workflow_dispatch",
            "head_branch": "main",
            "head_sha": pin["product_commit"],
            "path": ".github/workflows/daylight-candidate.yml",
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
        }
        artifact = {
            "id": windows["id"],
            "workflow_run": {"id": windows["run"], "head_sha": pin["product_commit"]},
            "expired": False,
            "name": "daylight-windows-unsigned",
            "digest": "sha256:" + digest,
        }
        done = json.dumps({"workflow_runs": [{"status": "completed"}]})
        idle = json.dumps({"workflow_runs": []})
        stable = []
        for _ in range(3):
            stable += [done] + [idle] * 5
        replies = stable + [json.dumps(artifact), json.dumps(run)]

        def fetch():
            check.fetch("windows", str(windows["id"]), digest)

        with patch("subprocess.check_output", side_effect=replies) as api:
            fetch()
            self.assertEqual(api.call_count, 20)
            for index, name in (
                (0, "package_and_publish_release.yml"),
                (6, "publish_release.yml"),
                (12, "package.yml"),
                (18, f"artifacts/{windows['id']}"),
                (19, f"runs/{windows['run']}"),
            ):
                self.assertIn(name, api.call_args_list[index].args[0][-1])
        with patch(
            "subprocess.check_output",
            side_effect=[done, json.dumps({"workflow_runs": [{"status": "queued"}]})],
        ):
            self.assertRaisesRegex(ValueError, "Stable priority", fetch)
        for field, value in (("head_sha", "b" * 40), ("id", 123)):
            altered = {**run, field: value}
            other = {**artifact, "workflow_run": {"id": altered["id"], "head_sha": altered["head_sha"]}}
            with patch("subprocess.check_output", side_effect=stable + [
                    json.dumps(other), json.dumps(altered)]):
                self.assertRaisesRegex(ValueError, "Unreviewed", fetch)
        with patch(
            "subprocess.check_output",
            side_effect=subprocess.CalledProcessError(1, "gh"),
        ):
            self.assertRaises(subprocess.CalledProcessError, fetch)

    def test_fetch_stable_priority_finds_active_runs_outside_the_recent_page(self):
        pin = check.candidate()
        windows = pin["inputs"]["windows"]
        digest = windows["digest"][7:]
        run = {
            "id": windows["run"],
            "repository": {"id": 437505831},
            "head_repository": {"id": 437505831},
            "event": "workflow_dispatch",
            "head_branch": "main",
            "head_sha": pin["product_commit"],
            "path": ".github/workflows/daylight-candidate.yml",
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
        }
        artifact = {
            "id": windows["id"],
            "workflow_run": {"id": windows["run"], "head_sha": pin["product_commit"]},
            "expired": False,
            "name": "daylight-windows-unsigned",
            "digest": "sha256:" + digest,
        }

        def reply(command, *args, **kwargs):
            path = command[-1]
            if "status=queued" in path:
                return json.dumps({"workflow_runs": [{"status": "queued"}]})
            if "workflows/package" in path or "workflows/publish_release" in path:
                return json.dumps({"workflow_runs": [{"status": "completed"}] * 100})
            if f"artifacts/{windows['id']}" in path:
                return json.dumps(artifact)
            if f"runs/{windows['run']}" in path:
                return json.dumps(run)
            raise AssertionError(path)

        with patch("subprocess.check_output", side_effect=reply):
            self.assertRaisesRegex(
                ValueError, "Stable priority", check.fetch,
                "windows", str(windows["id"]), digest,
            )

    def archive(self, extra=None, wrong=False):
        blob = io.BytesIO()
        with zipfile.ZipFile(blob, "w") as z:
            entry = zipfile.ZipInfo("core/product.exe")
            entry.external_attr = 0o100755 << 16
            z.writestr(entry, b"browser")
            if extra is not None:
                z.writestr(extra, b"other")

        def download(command, stdout, **kwargs):
            stdout.write(blob.getvalue())

        with (
            patch("subprocess.run", side_effect=download),
            patch.object(check, "validate_product") as validate,
        ):
            digest = hashlib.sha256(blob.getvalue()).hexdigest()
            check.unpack("42", "0" * 64 if wrong else digest, "windows")
            validate.assert_called_once_with(self.root / "unsigned", "windows")

    def test_accept(self):
        self.archive()
        exe = self.root / "unsigned/core/product.exe"
        self.assertEqual(exe.read_bytes(), b"browser")
        if os.name != "nt":
            self.assertEqual(exe.stat().st_mode & 0o777, 0o755)

    def test_reject(self):
        link = zipfile.ZipInfo("alias")
        link.external_attr = 0o120777 << 16
        for i, extra in enumerate(["../outside", "Core/PRODUCT.exe", link, None]):
            out = self.root / str(i)
            out.mkdir()
            with (
                self.subTest(extra=extra),
                patch.dict(os.environ, RUNNER_TEMP=str(out)),
            ):
                self.assertRaises(ValueError, self.archive, extra, extra is None)
                self.assertFalse((out / "outside").exists())
        with patch.object(
            zipfile.ZipFile,
            "infolist",
            return_value=[type("Large", (), {"file_size": 4000000001})],
        ):
            self.assertRaisesRegex(ValueError, "Oversize", self.archive)

    def test_mac_signing(self):
        app = self.root / "Floorp Daylight.app"
        main = app / "Contents/MacOS"
        helpers = [
            "plugin-container",
            "media-plugin-helper",
            "security-module-helper",
            "updater",
        ]
        for bundle in [app] + [main / (h + ".app") for h in helpers]:
            exe = bundle / "Contents/MacOS/browser"
            exe.parent.mkdir(parents=True)
            exe.touch()
            (bundle / "Contents/Info.plist").write_bytes(
                plistlib.dumps({"CFBundleExecutable": "browser"})
            )
        framework = main / "sample.framework"
        framework.mkdir()
        lib = framework / "lib"
        lib.write_bytes(bytes.fromhex("cffaedfe"))
        with (
            patch.object(mac.trust, "architectures", return_value={"arm64"}) as arch,
            patch.object(mac.trust, "validate") as trust,
            patch("subprocess.run") as run,
        ):
            self.assertRaises(ValueError, mac.sign, app, "test", "isolated")
            run.assert_not_called()
            arch.return_value = {"arm64", "x86_64"}
            mac.sign(app, "test", "isolated")
            trust.assert_called_once_with(app, check.BUNDLE)
            calls = [c.args[0] for c in run.call_args_list]
            self.assertEqual([cmd[-1] for cmd in calls[:2]], [lib, framework])
            self.assertIn("--verify", calls[-1])
            self.assertIn("--all-architectures", calls[-1])
            self.assertEqual(calls[-2][-2:], [mac.ROOT / "firefox.browser.xml", app])
            for name in helpers:
                (cmd,) = [cmd for cmd in calls if cmd[-1] == main / (name + ".app")]
                if name == "updater":
                    self.assertNotIn("--entitlements", cmd)
                else:
                    self.assertEqual(cmd[-2], mac.ROOT / (name + ".xml"))

    def test_public_anchors(self):
        certs = [
            (native.PATCHES / ("floorp-daylight-" + role + ".der")).read_bytes()
            for role in ("primary", "secondary")
        ]
        check.validate_anchors(b"".join(certs))
        for cert in certs:
            self.assertRaises(ValueError, check.validate_anchors, cert)

    def test_universal_updaters(self):
        contents = self.root / "Floorp Daylight.app/Contents"
        app = contents / "Resources"
        (app / "modules").mkdir(parents=True)
        bundle = "app.floorp.FloorpDaylight"
        info = {
            "CFBundleIdentifier": bundle,
            "SMPrivilegedExecutables": {
                bundle + ".updater": "",
                bundle + ".dmgInstallHelper": "",
            },
        }
        plist = contents / "Info.plist"
        plist.write_bytes(plistlib.dumps(info))
        (app / "application.ini").write_text(
            "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\n"
            "[AppUpdate]\nURL=https://%NORA_UPDATE_HOST%update.xml\n"
        )
        (app / "modules/UpdateUtils.sys.mjs").write_bytes(b"test route")
        pair = b"".join(
            (native.PATCHES / ("floorp-daylight-" + role + ".der")).read_bytes()
            for role in ("primary", "secondary")
        )
        binaries = {}
        for arch in ("x86_64", "arm64"):
            binaries[(bundle + ".updater", arch)] = pair
            binaries[("UpdateSettings", arch)] = b"\0floorp-daylight\0"
        with (
            patch.object(
                check,
                "slice_bytes",
                side_effect=lambda path, arch: binaries[(path.name, arch)],
            ),
            patch.object(check, "ROUTE", hashlib.sha256(b"test route").hexdigest()),
        ):
            check.validate_product(self.root, "macos")
            for key, value in binaries.items():
                binaries[key] = b"\0floorp\0"
                self.assertRaises(
                    ValueError, check.validate_product, self.root, "macos"
                )
                binaries[key] = value
            info["CFBundleIdentifier"] = "app.floorp.Floorp"
            plist.write_bytes(plistlib.dumps(info))
            self.assertRaises(ValueError, check.validate_product, self.root, "macos")
