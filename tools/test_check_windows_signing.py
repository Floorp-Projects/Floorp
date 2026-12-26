# SPDX-License-Identifier: MPL-2.0
from pathlib import Path
import struct
import tempfile
import unittest

from check_windows_signing import check


def fixture(signed, magic=0x20B):
    data = bytearray(512)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 60, 128)
    data[128:132] = b"PE\0\0"
    struct.pack_into("<H", data, 152, magic)
    if signed:
        directories = 96 if magic == 0x10B else 112
        struct.pack_into("<II", data, 152 + directories + 32, 496, 16)
        struct.pack_into("<IHH", data, 496, 16, 0x200, 2)
    return data


class WindowsSigningTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.before = Path(tmp.name) / "before"
        self.after = Path(tmp.name) / "after"
        self.nested = Path("core/installation_dir_layout/versioned/InstallationDirLayout.DLL")
        for root in (self.before, self.after):
            (root / self.nested).parent.mkdir(parents=True)
            (root / "setup.exe").write_bytes(fixture(root == self.after, 0x10B))
            (root / "core/floorp.exe").write_bytes(fixture(root == self.after))
            (root / self.nested).write_bytes(fixture(root == self.after))
            (root / "core/vendor.dll").write_bytes(fixture(True))

    def test_preserved_and_new_certificates(self):
        check(self.before, self.after)

    def test_unsigned_nested_dll(self):
        (self.after / self.nested).write_bytes(fixture(False))
        with self.assertRaisesRegex(ValueError, "Missing embedded signature.*InstallationDirLayout"):
            check(self.before, self.after)

    def test_missing_binary(self):
        (self.after / self.nested).unlink()
        with self.assertRaisesRegex(ValueError, "inventory changed"):
            check(self.before, self.after)

    def test_presigned_vendor_binary_replaced(self):
        (self.after / "core/vendor.dll").write_bytes(fixture(True) + b"modified")
        with self.assertRaisesRegex(ValueError, "Previously signed binary changed"):
            check(self.before, self.after)

    def test_unexpected_binary(self):
        (self.after / self.nested.parent / "extra.dll").write_bytes(fixture(True))
        with self.assertRaisesRegex(ValueError, "inventory changed"):
            check(self.before, self.after)

    def test_required_executables(self):
        for name in ("setup.exe", "core/floorp.exe"):
            with self.subTest(name=name):
                for root in (self.before, self.after):
                    (root / name).unlink()
                with self.assertRaisesRegex(ValueError, "Missing core/floorp.exe or setup.exe"):
                    check(self.before, self.after)
                for root in (self.before, self.after):
                    (root / name).write_bytes(fixture(root == self.after))

    def test_symlink(self):
        (self.after / "link.dll").symlink_to(self.nested)
        with self.assertRaisesRegex(ValueError, "Unexpected symlink"):
            check(self.before, self.after)

    def test_invalid_certificate_bounds_and_type(self):
        for offset, fmt, value in [(296, "I", 0), (300, "I", 7), (496, "I", 17),
                                   (500, "H", 0), (502, "H", 1)]:
            with self.subTest(offset=offset):
                data = fixture(True)
                struct.pack_into("<" + fmt, data, offset, value)
                (self.after / self.nested).write_bytes(data)
                with self.assertRaisesRegex(ValueError, "Missing embedded signature"):
                    check(self.before, self.after)

    def test_truncated_certificate(self):
        (self.after / self.nested).write_bytes(fixture(True)[:-1])
        with self.assertRaisesRegex(ValueError, "Missing embedded signature"):
            check(self.before, self.after)


if __name__ == "__main__":
    unittest.main()
