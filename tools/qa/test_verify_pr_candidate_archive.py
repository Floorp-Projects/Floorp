# SPDX-License-Identifier: MPL-2.0

import hashlib
import io
import stat
import unittest
import zipfile

from verify_pr_candidate_archive import CandidateError, validate_manifest, verify_archive


PACKAGE = "floorp-12.21.5@162.0.en-US.linux-x86_64.tar.xz"


def artifact_zip(*members):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        for name, mode in members:
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = mode << 16
            zipped.writestr(entry, b"mock package")
    digest = "sha256:" + hashlib.sha256(archive.getvalue()).hexdigest()
    return archive, digest


class VerifyArchiveTest(unittest.TestCase):
    def test_accepts_exact_linux_package(self):
        archive, digest = artifact_zip((PACKAGE, stat.S_IFREG | 0o644))
        self.assertEqual(
            verify_archive(archive, digest),
            {
                "digest": digest,
                "size_bytes": len(archive.getvalue()),
                "member": PACKAGE,
                "member_size_bytes": len(b"mock package"),
            },
        )

    def test_rejects_digest_mismatch_before_opening_zip(self):
        with self.assertRaisesRegex(CandidateError, "SHA-256"):
            verify_archive(io.BytesIO(b"not the recorded file"), "sha256:" + "0" * 64)

    def test_rejects_paths_and_other_platforms(self):
        for name in ("../" + PACKAGE, "dir\\" + PACKAGE, PACKAGE.replace("linux", "win")):
            with self.subTest(name=name), self.assertRaisesRegex(CandidateError, "Linux package"):
                archive, digest = artifact_zip((name, stat.S_IFREG | 0o644))
                verify_archive(archive, digest)

    def test_rejects_symlink_and_executable(self):
        for mode in (stat.S_IFLNK | 0o644, stat.S_IFREG | 0o755):
            with self.subTest(mode=mode), self.assertRaisesRegex(CandidateError, "regular"):
                archive, digest = artifact_zip((PACKAGE, mode))
                verify_archive(archive, digest)

    def test_rejects_more_than_one_member(self):
        archive, digest = artifact_zip(
            (PACKAGE, stat.S_IFREG | 0o644),
            ("other.txt", stat.S_IFREG | 0o644),
        )
        with self.assertRaisesRegex(CandidateError, "exactly one"):
            verify_archive(archive, digest)


class ValidateManifestTest(unittest.TestCase):
    def test_binds_artifact_name_to_run_and_attempt(self):
        manifest = {
            "schema_version": 1,
            "repository": "Floorp-Projects/Floorp",
            "pr_number": 4,
            "head_sha": "a" * 40,
            "run_id": 5,
            "run_attempt": 2,
            "target": "linux-x64",
            "artifact": {"id": 6, "name": "product-floorp-5-2", "digest": "sha256:" + "0" * 64},
        }
        self.assertEqual(validate_manifest(manifest), manifest)
        manifest["artifact"]["name"] = "product-floorp-5-1"
        with self.assertRaisesRegex(CandidateError, "artifact name"):
            validate_manifest(manifest)


if __name__ == "__main__":
    unittest.main()
