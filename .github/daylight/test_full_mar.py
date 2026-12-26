# SPDX-License-Identifier: MPL-2.0
import json
import struct
import tempfile
import unittest
from pathlib import Path

import full_mar


class FullUpdate(unittest.TestCase):
    def test_sources(self):
        for target in full_mar.FILES:
            workflow = (
                "daylight-candidate" if target == "linux" else "daylight-os-signing"
            )
            run = {
                "repository": {"id": 437505831},
                "head_repository": {"id": 437505831},
                "path": f".github/workflows/{workflow}.yml",
                "head_branch": "main",
                "head_sha": "a" * 40,
                "event": "workflow_dispatch",
                "run_attempt": 1,
                "status": "completed",
                "conclusion": "success",
            }
            full_mar.validate_run(run, target, "a" * 40)
            for key, other in (
                ("head_repository", {"id": 123}),
                ("head_sha", "c" * 40),
                ("head_branch", "beta"),
                ("path", ".github/workflows/package.yml"),
                ("run_attempt", 2),
                ("conclusion", "cancelled"),
            ):
                self.assertRaises(
                    ValueError,
                    full_mar.validate_run,
                    {**run, key: other},
                    target,
                    "a" * 40,
                )

    def test_header(self):
        prefix = struct.pack(">4sIQIIII", b"MAR1", 170, 200, 0, 1, 104, 1)
        header = prefix + (b"floorp-daylight\x00" + full_mar.PIN["version"].encode() + b"\0").ljust(96, b"\0")
        full_mar.verify_header(header, 200)
        for other in [
            header[:-1],
            header.replace(b"daylight", b"starlite"),
            header.replace(full_mar.PIN["version"].encode(), b"999.0"),
            header[:19] + b"\x01" + header[20:],
        ]:
            self.assertRaises(ValueError, full_mar.verify_header, other, 200)
        self.assertRaises(ValueError, full_mar.verify_header, header, 201)

    def test_identity(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            file = root / "application.ini"
            ini = "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\nVersion=%s\nBuildID=20261216100000\n"
            ini = ini % full_mar.PIN["version"]
            file.write_text(ini)
            meta = {
                "flavor": "daylight",
                "geckoVersion": full_mar.PIN["version"],
                "displayVersion": "Floorp Daylight Snapshot 2026-12-16",
                "machineVersion": "12.21.6-daylight.3",
                "snapshotSequence": "3",
            }
            version = root / "daylight-version.json"
            version.write_text(json.dumps(meta))
            browser = root / "browser"
            browser.mkdir()
            (browser / "buildid2").write_text("019afa12-3456-7123-8123-0123456789ab")
            self.assertEqual(
                full_mar.version(root),
                (
                    "12.21.6-daylight.3",
                    "20261216100000",
                    full_mar.PIN["version"],
                    "Floorp Daylight Snapshot 2026-12-16",
                    "019afa12-3456-7123-8123-0123456789ab",
                ),
            )
            (browser / "buildid2").write_text("not-a-uuid")
            self.assertRaises(ValueError, full_mar.version, root)
            (browser / "buildid2").write_text("019afa12-3456-7123-8123-0123456789ab")
            version.write_text(json.dumps({**meta, "displayVersion": "Floorp Daylight Snapshot 2026-02-30"}))
            self.assertRaises(ValueError, full_mar.version, root)
            version.write_text(json.dumps({**meta, "machineVersion": "12.21.6-daylight.65536",
                                           "snapshotSequence": "65536"}))
            self.assertRaises(ValueError, full_mar.version, root)
            version.write_text(json.dumps({**meta, "snapshotSequence": "4"}))
            self.assertRaises(ValueError, full_mar.version, root)
            file.write_text(ini.replace("Floorp-Daylight", "Floorp"))
            version.write_text(json.dumps(meta))
            self.assertRaises(ValueError, full_mar.version, root)
