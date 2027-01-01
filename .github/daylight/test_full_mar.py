# SPDX-License-Identifier: MPL-2.0
import json
import lzma
import struct
import tempfile
import unittest
import zipfile
from pathlib import Path

import full_mar

MACHINE = "12.21.6-daylight.3"
BUILD = "20261216100000"
DISPLAY = "Floorp Daylight Snapshot 2026-12-16"
BUILDID2 = "019afa12-3456-7123-8123-0123456789ab"
OTHER_BUILDID2 = "019afa12-3456-7123-8123-0123456789ac"
CONSTANTS_PATH = "noraneko-candidate/resource/modules/NoranekoConstants.sys.mjs"


def generated_constants(machine=MACHINE, buildid2=BUILDID2):
    return (
        "//#region ../../browser-features/modules/modules/NoranekoConstants.sys.mts\n"
        "const NoranekoConstants = Object.freeze({\n"
        f"\tversion2: \"{machine}\",\n"
        f"\tbuildID2: \"{buildid2}\"\n"
        "});\n"
        "//#endregion\n"
        "export { NoranekoConstants };\n"
    ).encode()


def application_ini(build=BUILD):
    return (
        "[App]\nProfile=Floorp-Daylight\nRemotingName=floorp-daylight\n"
        f"Version={full_mar.PIN['version']}\nBuildID={build}\n"
    ).encode()


def version_metadata(machine=MACHINE):
    return json.dumps({
        "flavor": "daylight",
        "geckoVersion": full_mar.PIN["version"],
        "displayVersion": DISPLAY,
        "machineVersion": machine,
        "snapshotSequence": machine.rsplit(".", 1)[1],
    }).encode()


def write_product(root):
    (root / "application.ini").write_bytes(application_ini())
    (root / "daylight-version.json").write_bytes(version_metadata())
    browser = root / "browser"
    browser.mkdir()
    (browser / "buildid2").write_text(BUILDID2)
    constants = root / CONSTANTS_PATH
    constants.parent.mkdir(parents=True)
    constants.write_bytes(generated_constants())


def xz(data, dictionary=None):
    if dictionary is None:
        return lzma.compress(data)
    return lzma.compress(
        data,
        format=lzma.FORMAT_XZ,
        check=lzma.CHECK_CRC64,
        filters=[{"id": lzma.FILTER_LZMA2, "dict_size": dictionary}],
    )


def mar_archive(entries):
    content = []
    rows = []
    offset = 128
    for name, compressed in entries:
        rows.append(struct.pack(">III", offset, len(compressed), 420) + name.encode() + b"\0")
        content.append(compressed)
        offset += len(compressed)
    index = offset
    index_data = b"".join(rows)
    size = index + 4 + len(index_data)
    product = (b"floorp-daylight\x00" + full_mar.PIN["version"].encode() + b"\0").ljust(96, b"\0")
    header = struct.pack(">4sIQIIII", b"MAR1", index, size, 0, 1, 104, 1) + product
    return header + b"".join(content) + struct.pack(">I", len(index_data)) + index_data


def product_entries(target, machine=MACHINE, buildid2=BUILDID2):
    prefix = "Contents/Resources/" if target == "mac" else ""
    entries = {
        prefix + "application.ini": xz(application_ini()),
        prefix + "daylight-version.json": xz(version_metadata(machine)),
        prefix + "browser/buildid2": xz(buildid2.encode()),
        prefix + CONSTANTS_PATH: xz(generated_constants(machine, buildid2)),
    }
    if target == "mac":
        empty_zip = b"PK\x05\x06" + bytes(18)
        entries[prefix + "omni.ja"] = xz(empty_zip)
        entries[prefix + "browser/omni.ja"] = xz(empty_zip)
    return entries


def product_mar(target, machine=MACHINE, buildid2=BUILDID2, replacements=None, remove=()):
    entries = product_entries(target, machine, buildid2)
    if replacements:
        entries.update(replacements)
    for name in remove:
        entries.pop(name, None)
    return mar_archive(entries.items())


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
            write_product(root)
            self.assertEqual(
                full_mar.version(root),
                (
                    MACHINE,
                    BUILD,
                    full_mar.PIN["version"],
                    DISPLAY,
                    BUILDID2,
                ),
            )
            browser = root / "browser"
            version = root / "daylight-version.json"
            meta = json.loads(version.read_bytes())
            (browser / "buildid2").write_text("not-a-uuid")
            self.assertRaises(ValueError, full_mar.version, root)
            (browser / "buildid2").write_text(BUILDID2)
            version.write_text(json.dumps({**meta, "displayVersion": "Floorp Daylight Snapshot 2026-02-30"}))
            self.assertRaises(ValueError, full_mar.version, root)
            version.write_text(json.dumps({**meta, "machineVersion": "12.21.6-daylight.65536",
                                           "snapshotSequence": "65536"}))
            self.assertRaises(ValueError, full_mar.version, root)
            version.write_text(json.dumps({**meta, "snapshotSequence": "4"}))
            self.assertRaises(ValueError, full_mar.version, root)
            (root / "application.ini").write_bytes(application_ini().replace(b"Floorp-Daylight", b"Floorp"))
            version.write_text(json.dumps(meta))
            self.assertRaises(ValueError, full_mar.version, root)

    def test_identity_requires_a_valid_utc_buildid(self):
        impossible = "20260230100000"
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write_product(root)
            (root / "application.ini").write_bytes(application_ini(impossible))
            self.assertRaises(ValueError, full_mar.version, root)
            (root / "application.ini").write_bytes(application_ini())
            self.assertEqual(full_mar.version(root)[1], BUILD)

            mar = root / "invalid-build.mar"
            mar.write_bytes(product_mar(
                "linux",
                replacements={"application.ini": xz(application_ini(impossible))},
            ))
            self.assertRaises(ValueError, full_mar.mar_version, mar, "linux")
            valid = root / "valid-build.mar"
            valid.write_bytes(product_mar("linux"))
            self.assertEqual(full_mar.mar_version(valid, "linux")[1], BUILD)

    def test_tree_identity_requires_the_generated_constants_module(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write_product(root)
            constants = root / CONSTANTS_PATH
            original = constants.read_bytes()
            constants.unlink()
            self.assertRaises(ValueError, full_mar.version, root)
            for malformed in (
                b"",
                original + b"// unexpected\n",
                original.replace(b"version2", b"version", 1),
                original.replace(
                    b"\tbuildID2",
                    b"\tversion2: \"12.21.6-daylight.3\",\n\tbuildID2",
                    1,
                ),
                generated_constants("not-a-machine", BUILDID2),
                generated_constants(MACHINE, "not-a-uuid"),
                generated_constants("12.21.6-daylight.4", BUILDID2),
                generated_constants(MACHINE, OTHER_BUILDID2),
            ):
                constants.write_bytes(malformed)
                with self.subTest(malformed=malformed[:40]):
                    self.assertRaises(ValueError, full_mar.version, root)

    def test_tree_identity_requires_loose_metadata_even_when_omni_contains_it(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write_product(root)
            loose = root / "daylight-version.json"
            metadata = loose.read_bytes()
            loose.unlink()
            with zipfile.ZipFile(root / "omni.ja", "w") as omni:
                omni.writestr("daylight-version.json", metadata)
            self.assertRaises(ValueError, full_mar.version, root)

    def test_mar_identity_positive_platform_layouts(self):
        expected = (MACHINE, BUILD, full_mar.PIN["version"], DISPLAY, BUILDID2)
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for target in full_mar.FILES:
                path = root / f"{target}.mar"
                path.write_bytes(product_mar(target))
                with self.subTest(target=target):
                    self.assertEqual(full_mar.mar_version(path, target), expected)

    def test_mar_accepts_metadata_at_the_plaintext_limit(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "boundary.mar"
            padding = 4096 - len(application_ini()) - 2
            boundary_ini = application_ini() + b"#" + b"x" * padding + b"\n"
            self.assertEqual(len(boundary_ini), 4096)
            path.write_bytes(product_mar(
                "linux",
                replacements={"application.ini": xz(boundary_ini)},
            ))
            self.assertEqual(
                full_mar.mar_version(path, "linux"),
                (MACHINE, BUILD, full_mar.PIN["version"], DISPLAY, BUILDID2),
            )

    def test_unsigned_mar_rejects_generated_identity_drift(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name, replacements in (
                ("machine", {CONSTANTS_PATH: xz(generated_constants("12.21.6-daylight.4", BUILDID2))}),
                ("buildid2", {CONSTANTS_PATH: xz(generated_constants(MACHINE, OTHER_BUILDID2))}),
            ):
                path = root / f"{name}.mar"
                path.write_bytes(product_mar("linux", replacements=replacements))
                with self.subTest(identity=name):
                    self.assertRaises(ValueError, full_mar.mar_version, path, "linux")

    def test_mar_rejects_missing_or_malformed_generated_identity(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            original = generated_constants()
            duplicate_entries = list(product_entries("linux").items()) + [
                (CONSTANTS_PATH, xz(generated_constants()))
            ]
            cases = {
                "duplicate-member": mar_archive(duplicate_entries),
                "missing": product_mar("linux", remove=(CONSTANTS_PATH,)),
                "empty": product_mar("linux", replacements={CONSTANTS_PATH: xz(b"")}),
                "trailing": product_mar("linux", replacements={CONSTANTS_PATH: xz(original + b"// unexpected\n")}),
                "reordered": product_mar("linux", replacements={CONSTANTS_PATH: xz(original.replace(b"version2", b"version", 1))}),
                "bad-machine": product_mar("linux", replacements={CONSTANTS_PATH: xz(generated_constants("not-a-machine", BUILDID2))}),
                "bad-buildid2": product_mar("linux", replacements={CONSTANTS_PATH: xz(generated_constants(MACHINE, "not-a-uuid"))}),
                "duplicate": product_mar("linux", replacements={CONSTANTS_PATH: xz(original.replace(
                    b"\tbuildID2",
                    b"\tversion2: \"12.21.6-daylight.3\",\n\tbuildID2",
                    1,
                ))}),
            }
            for name, raw in cases.items():
                path = root / f"{name}.mar"
                path.write_bytes(raw)
                with self.subTest(shape=name):
                    self.assertRaises(ValueError, full_mar.mar_version, path, "linux")

    def test_mar_rejects_malformed_and_absent_metadata_values(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            cases = {
                "missing-ini": product_mar("linux", remove=("application.ini",)),
                "missing-json": product_mar("linux", remove=("daylight-version.json",)),
                "missing-buildid2": product_mar("linux", remove=("browser/buildid2",)),
                "bad-json": product_mar("linux", replacements={"daylight-version.json": xz(b"{")}),
                "missing-ini-buildid": product_mar(
                    "linux",
                    replacements={"application.ini": xz(application_ini().replace(f"BuildID={BUILD}\n".encode(), b""))},
                ),
                "missing-machine": product_mar(
                    "linux",
                    replacements={"daylight-version.json": xz(json.dumps({
                        **json.loads(version_metadata()), "machineVersion": "",
                    }).encode())},
                ),
                "bad-buildid2": product_mar("linux", replacements={"browser/buildid2": xz(b"not-a-uuid")}),
            }
            for name, raw in cases.items():
                path = root / f"{name}.mar"
                path.write_bytes(raw)
                with self.subTest(shape=name):
                    self.assertRaises(ValueError, full_mar.mar_version, path, "linux")

    def test_mar_member_limits_and_stream_integrity(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            valid = xz(application_ini())
            large_ini = application_ini() + b"#" + b"x" * 5000 + b"\n"
            compressed_size = product_mar(
                "linux",
                replacements={"application.ini": valid + bytes(4097 - len(valid))},
            )
            oversized = root / "compressed-size.mar"
            oversized.write_bytes(compressed_size)
            with self.assertRaisesRegex(ValueError, "Invalid MAR metadata member size"):
                full_mar.mar_version(oversized, "linux")
            cases = {
                "plain-size": product_mar(
                    "linux",
                    replacements={"application.ini": xz(large_ini)},
                ),
                "decoder-memory": product_mar(
                    "linux",
                    replacements={"application.ini": xz(application_ini(), 32 * 1024 * 1024)},
                ),
                "truncated": product_mar(
                    "linux",
                    replacements={"application.ini": valid[:-5]},
                ),
                "concatenated": product_mar(
                    "linux",
                    replacements={"application.ini": valid + xz(application_ini())},
                ),
                "trailing": product_mar(
                    "linux",
                    replacements={"application.ini": valid + b"x"},
                ),
                "malformed": product_mar(
                    "linux",
                    replacements={"application.ini": b"not xz"},
                ),
            }
            for name, raw in cases.items():
                path = root / f"{name}.mar"
                path.write_bytes(raw)
                with self.subTest(shape=name):
                    self.assertRaises(ValueError, full_mar.mar_version, path, "linux")
