# SPDX-License-Identifier: MPL-2.0
import hashlib
from pathlib import Path
import tempfile
import unittest

import update_feed


TAG = "v12.21.6-daylight.2"
MACHINE = "12.21.6-daylight.2"
DISPLAY = "Floorp Daylight Snapshot 2026-12-19"
GECKO = "163.0"
BUILD_IDS = {
    "linux": "20261219060000",
    "windows": "20261219060100",
    "mac": "20261219060200",
}
BUILD_ID2 = {
    "linux": "019afa12-3456-7123-8123-012345678901",
    "windows": "019afa12-3456-7123-8123-012345678902",
    "mac": "019afa12-3456-7123-8123-012345678903",
}
MAR_BYTES = {
    "linux": b"linux signed mar",
    "windows": b"windows signed mar",
    "mac": b"mac signed mar",
}
ENDPOINTS = {
    "browser/daylight/WINNT/x86_64/update.xml",
    "browser/daylight/Linux/x86_64/update.xml",
    "browser/daylight/Darwin/x86_64/update.xml",
    "browser/daylight/Darwin/aarch64/update.xml",
}
EMPTY_OFFER = b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n'


def candidate_metadata(machine=MACHINE):
    return {
        "channel": "daylight",
        "commit": "a" * 40,
        "product": {"product_commit": "a" * 40, "sequence": "2"},
        "sources": {
            target: {
                "run": 42,
                "machineVersion": machine,
                "buildID": BUILD_IDS[target],
                "geckoVersion": GECKO,
                "displayVersion": DISPLAY,
                "buildID2": BUILD_ID2[target],
            }
            for target in ("linux", "windows", "mac")
        },
    }


def write_mars(root):
    names = {
        "linux": "floorp-daylight-linux-full.mar",
        "windows": "floorp-daylight-windows-full.mar",
        "mac": "floorp-daylight-mac-full.mar",
    }
    for target, data in MAR_BYTES.items():
        (root / names[target]).write_bytes(data)


def feed_fixture(root):
    write_mars(root)
    return update_feed.build(candidate_metadata(), TAG, root)


def update_xml(target, machine=MACHINE, data=None, build_id=None, build_id2=None):
    data = MAR_BYTES[target] if data is None else data
    build_id = BUILD_IDS[target] if build_id is None else build_id
    build_id2 = BUILD_ID2[target] if build_id2 is None else build_id2
    names = {
        "linux": "floorp-daylight-linux-full.mar",
        "windows": "floorp-daylight-windows-full.mar",
        "mac": "floorp-daylight-mac-full.mar",
    }
    digest = hashlib.sha512(data).hexdigest()
    size = len(data)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<updates>\n'
        f'  <update type="minor" displayVersion="{DISPLAY}" appVersion="{GECKO}" platformVersion="{GECKO}" buildID="{build_id}" appVersion2="{machine}" buildID2="{build_id2}" detailsURL="https://github.com/Floorp-Projects/Floorp/releases/tag/v{machine}">\n'
        f'    <patch type="complete" URL="https://github.com/Floorp-Projects/Floorp/releases/download/v{machine}/{names[target]}" size="{size}" hashFunction="sha512" hashValue="{digest}"/>\n'
        '  </update>\n'
        '</updates>\n'
    )


class UpdateFeed(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "payload"
        self.root.mkdir()

    def test_build_generates_only_verified_platform_endpoints(self):
        feed = feed_fixture(self.root)
        self.assertEqual(feed["schema"], "floorp-daylight-update-feed-v1")
        self.assertEqual(feed["channel"], "daylight")
        self.assertEqual(feed["tag"], TAG)
        self.assertEqual(set(feed["endpoints"]), ENDPOINTS)
        self.assertNotIn("browser/daylight/Linux/aarch64/update.xml", feed["endpoints"])

        windows = feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]
        self.assertEqual(windows["xml"], update_xml("windows"))
        self.assertEqual(
            windows["sha256"],
            "sha256:" + hashlib.sha256(windows["xml"].encode()).hexdigest(),
        )
        self.assertEqual(windows["target"], "windows")
        self.assertEqual(windows["asset"], "floorp-daylight-windows-full.mar")

        mac_x64 = feed["endpoints"]["browser/daylight/Darwin/x86_64/update.xml"]["xml"]
        mac_arm = feed["endpoints"]["browser/daylight/Darwin/aarch64/update.xml"]["xml"]
        self.assertEqual(mac_x64, update_xml("mac"))
        self.assertEqual(mac_arm, mac_x64)
        self.assertIn("floorp-daylight-linux-full.mar", feed["endpoints"]["browser/daylight/Linux/x86_64/update.xml"]["xml"])

    def test_build_rejects_mixed_missing_or_incompatible_metadata(self):
        write_mars(self.root)
        cases = []
        mixed = candidate_metadata()
        mixed["sources"]["linux"]["machineVersion"] = "12.21.6-daylight.3"
        cases.append((mixed, "same Daylight version"))
        missing = candidate_metadata()
        del missing["sources"]["windows"]["buildID2"]
        cases.append((missing, "buildID2"))
        bad_uuid = candidate_metadata()
        bad_uuid["sources"]["mac"]["buildID2"] = "not-a-uuid"
        cases.append((bad_uuid, "buildID2"))
        bad_channel = candidate_metadata() | {"channel": "stable"}
        cases.append((bad_channel, "daylight"))
        bad_gecko = candidate_metadata()
        bad_gecko["sources"]["linux"]["geckoVersion"] = "not a version"
        cases.append((bad_gecko, "geckoVersion"))
        mixed_gecko = candidate_metadata()
        mixed_gecko["sources"]["linux"]["geckoVersion"] = "164.0"
        cases.append((mixed_gecko, "same Gecko version"))
        for metadata, message in cases:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                update_feed.build(metadata, TAG, self.root)

        incomplete = self.root / "incomplete"
        incomplete.mkdir()
        write_mars(incomplete)
        (incomplete / "floorp-daylight-mac-full.mar").unlink()
        with self.assertRaisesRegex(ValueError, "mac-full.mar"):
            update_feed.build(candidate_metadata(), TAG, incomplete)

    def test_validate_rejects_semantically_modified_feed_xml(self):
        feed = feed_fixture(self.root)
        self.assertIs(update_feed.validate(feed), feed)
        endpoint = "browser/daylight/WINNT/x86_64/update.xml"

        def changed(old, new):
            copy = {k: dict(v) if k == "endpoints" else v for k, v in feed.items()}
            copy["endpoints"] = {k: dict(v) for k, v in feed["endpoints"].items()}
            entry = copy["endpoints"][endpoint]
            entry["xml"] = entry["xml"].replace(old, new, 1)
            entry["sha256"] = "sha256:" + hashlib.sha256(entry["xml"].encode()).hexdigest()
            return copy

        cases = [
            changed('type="minor" displayVersion="' + DISPLAY + '"', 'displayVersion="' + DISPLAY + '" type="minor"'),
            changed('<update type', '<update  type'),
            changed('type="minor" displayVersion', 'type="major" displayVersion'),
            changed("https://github.com/Floorp-Projects/Floorp/releases/tag/", "https://example.invalid/tag/"),
            changed("https://github.com/Floorp-Projects/Floorp/releases/download/", "https://example.invalid/download/"),
            changed('patch type="complete"', 'patch type="partial"'),
            changed('size="18"', 'size="0"'),
            changed('hashFunction="sha512"', 'hashFunction="sha256"'),
        ]
        for index, corrupted in enumerate(cases):
            with self.subTest(index=index), self.assertRaisesRegex(ValueError, "Endpoint XML mismatch"):
                update_feed.validate(corrupted)

        extra = {**feed, "endpoints": dict(feed["endpoints"])}
        extra["endpoints"]["browser/daylight/Linux/aarch64/update.xml"] = dict(
            extra["endpoints"]["browser/daylight/Linux/x86_64/update.xml"]
        )
        with self.assertRaisesRegex(ValueError, "exactly the verified endpoint set"):
            update_feed.validate(extra)

    def test_endpoint_xml_is_decoded_strictly_as_utf8(self):
        valid_empty = [
            EMPTY_OFFER,
            b"<updates />",
            b'<?xml version="1.0" encoding="utf-8"?><updates />',
            b"\xef\xbb\xbf" + EMPTY_OFFER,
        ]
        for index, raw in enumerate(valid_empty):
            with self.subTest(valid=index):
                self.assertIsNone(update_feed.parse_offer(raw))

        offer = update_feed.parse_offer(update_xml("windows").encode())
        self.assertEqual(offer["appVersion"], GECKO)
        self.assertEqual(offer["platformVersion"], GECKO)

        utf16 = '<?xml version="1.0" encoding="UTF-16"?><updates />'
        utf32 = '<?xml version="1.0" encoding="UTF-32"?><updates />'
        latin1 = '<?xml version="1.0" encoding="ISO-8859-1"?><updates><!--é--></updates>'.encode("latin-1")
        invalid = [
            ("utf-16 with BOM", utf16.encode("utf-16")),
            ("utf-16 little endian", utf16.encode("utf-16-le")),
            ("utf-16 big endian", utf16.encode("utf-16-be")),
            ("utf-32 with BOM", utf32.encode("utf-32")),
            ("utf-32 little endian", utf32.encode("utf-32-le")),
            ("utf-32 big endian", utf32.encode("utf-32-be")),
            ("latin-1 bytes", latin1),
            ("utf-16 declaration", b'<?xml version="1.0" encoding="UTF-16"?><updates />'),
            ("utf-32 declaration", b"<?xml version='1.0' encoding='UTF-32'?><updates />"),
            ("non-utf-8 declaration", b'<?xml version="1.0" encoding="ISO-8859-1"?><updates />'),
            ("nul byte", EMPTY_OFFER[:-1] + b"\x00\n"),
        ]
        for name, raw in invalid:
            with self.subTest(invalid=name), self.assertRaisesRegex(ValueError, "foreign or malformed"):
                update_feed.parse_offer(raw)

    def test_endpoint_xml_rejects_dtds_and_entities_regardless_of_encoding(self):
        encodings = [
            ("utf-8", "UTF-8"),
            ("utf-16", "UTF-16"),
            ("utf-16-le", "UTF-16"),
            ("utf-16-be", "UTF-16"),
            ("utf-32", "UTF-32"),
        ]
        for encoding, label in encodings:
            xml = update_xml("windows").replace('encoding="UTF-8"', f'encoding="{label}"', 1)
            xml = xml.replace(
                "\n<updates>\n",
                '\n<!DOCTYPE updates [<!ENTITY display "' + DISPLAY + '">]>\n<updates>\n',
                1,
            )
            xml = xml.replace(f'displayVersion="{DISPLAY}"', 'displayVersion="&display;"', 1)
            with self.subTest(encoding=encoding), self.assertRaisesRegex(ValueError, "foreign or malformed"):
                update_feed.parse_offer(xml.encode(encoding))

if __name__ == "__main__":
    unittest.main()
