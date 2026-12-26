# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

import fortnight as release
import release_feed
import update_feed


TAG = "v12.21.6-daylight.2"
COMMIT = "a" * 40
RELEASE_ID = 123456789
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


def payload_files():
    files = {}
    mar_names = {
        "floorp-daylight-linux-full.mar": "linux",
        "floorp-daylight-windows-full.mar": "windows",
        "floorp-daylight-mac-full.mar": "mac",
    }
    for name in sorted(release.FILES):
        raw = MAR_BYTES[mar_names[name]] if name in mar_names else b"approved public payload: " + name.encode() + b"\n"
        files[name] = [len(raw), "sha256:" + hashlib.sha256(raw).hexdigest()]
    return files


def feed_fixture(root):
    metadata = {
        "channel": "daylight",
        "commit": COMMIT,
        "product": {"product_commit": COMMIT, "sequence": "2"},
        "sources": {
            target: {
                "run": 42,
                "machineVersion": TAG[1:],
                "buildID": BUILD_IDS[target],
                "geckoVersion": "163.0",
                "displayVersion": "Floorp Daylight Snapshot 2026-12-19",
                "buildID2": BUILD_ID2[target],
            }
            for target in ("linux", "windows", "mac")
        },
    }
    names = {
        "linux": "floorp-daylight-linux-full.mar",
        "windows": "floorp-daylight-windows-full.mar",
        "mac": "floorp-daylight-mac-full.mar",
    }
    for target, data in MAR_BYTES.items():
        (root / names[target]).write_bytes(data)
    return update_feed.build(metadata, TAG, root)


class ReleaseFeed(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.feed = feed_fixture(self.root)
        self.files = payload_files()
        self.raw = release_feed.build(RELEASE_ID, COMMIT, self.files, self.feed)

    def test_build_is_exact_canonical_release_feed_json(self):
        self.assertLessEqual(len(self.raw), 64 * 1024)
        self.assertFalse(self.raw.endswith(b"\n"))
        self.assertEqual(self.raw.decode("utf-8"), json.dumps(
            json.loads(self.raw), sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        ))
        self.assertTrue(self.raw.startswith(b'{"commit":"' + COMMIT.encode() + b'"'))
        document = json.loads(self.raw)
        self.assertEqual(set(document), {"schema", "release", "commit", "files", "update_feed"})
        self.assertEqual(document["schema"], "floorp-daylight-release-feed-v1")
        self.assertEqual(document["release"], RELEASE_ID)
        self.assertEqual(document["commit"], COMMIT)
        self.assertEqual(document["files"], self.files)
        self.assertEqual(document["update_feed"], self.feed)
        self.assertEqual(set(document["files"]), release.FILES)
        self.assertNotIn(release_feed.ASSET, document["files"])

    def test_build_normalizes_only_public_file_size_and_digest_from_release_inventory(self):
        with_ids = {
            name: [index, *row]
            for index, (name, row) in enumerate(sorted(self.files.items()), 1)
        }
        self.assertEqual(release_feed.build(RELEASE_ID, COMMIT, with_ids, self.feed), self.raw)

    def test_validate_round_trips_only_the_exact_canonical_bytes(self):
        self.assertEqual(release_feed.validate(self.raw), json.loads(self.raw))
        self.assertTrue(release_feed.exact(self.raw, RELEASE_ID, COMMIT, self.files, self.feed))
        wrong_release = release_feed.build(RELEASE_ID + 1, COMMIT, self.files, self.feed)
        self.assertFalse(release_feed.exact(wrong_release, RELEASE_ID, COMMIT, self.files, self.feed))
        for index, changed in enumerate((
            self.raw + b"\n",
            json.dumps(json.loads(self.raw), indent=2).encode(),
            self.raw.replace(b'"release":123456789', b'"release":123456789.0', 1),
            self.raw.replace(b'"floorp-daylight-release-feed-v1"', b'"other"', 1),
            self.raw.replace(COMMIT.encode(), b"not-a-sha", 1),
            self.raw[:-1] + b",}",
        )):
            with self.subTest(changed=index), self.assertRaises(ValueError):
                release_feed.validate(changed)

    def test_validate_rejects_duplicate_missing_or_extra_keys_and_bad_file_rows(self):
        duplicate = self.raw.replace(
            b'"schema":"floorp-daylight-release-feed-v1"',
            b'"schema":"floorp-daylight-release-feed-v1","schema":"floorp-daylight-release-feed-v1"',
            1,
        )
        with self.assertRaisesRegex(ValueError, "Repeated"):
            release_feed.validate(duplicate)

        document = json.loads(self.raw)
        cases = []
        extra = document | {"extra": None}
        cases.append(extra)
        missing_file = json.loads(self.raw)
        del missing_file["files"]["floorp-daylight-linux-full.mar"]
        cases.append(missing_file)
        unexpected_file = json.loads(self.raw)
        unexpected_file["files"][release_feed.ASSET] = [1, "sha256:" + "0" * 64]
        cases.append(unexpected_file)
        bad_size = json.loads(self.raw)
        bad_size["files"]["floorp-daylight-linux-full.mar"][0] = True
        cases.append(bad_size)
        bad_digest = json.loads(self.raw)
        bad_digest["files"]["floorp-daylight-linux-full.mar"][1] = "0" * 64
        cases.append(bad_digest)
        bad_feed = json.loads(self.raw)
        bad_feed["update_feed"]["endpoints"].popitem()
        cases.append(bad_feed)
        for index, value in enumerate(cases):
            raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
            with self.subTest(case=index), self.assertRaises(ValueError):
                release_feed.validate(raw)
        with self.assertRaises(ValueError):
            release_feed.validate(b" " * (64 * 1024 + 1))

    def changed_feed(self, endpoint, old, new):
        feed = json.loads(json.dumps(self.feed))
        entry = feed["endpoints"][endpoint]
        entry["xml"] = entry["xml"].replace(old, new, 1)
        entry["sha256"] = "sha256:" + hashlib.sha256(entry["xml"].encode()).hexdigest()
        return feed

    def release_feed_bytes_with_feed(self, feed):
        document = json.loads(self.raw)
        document["update_feed"] = feed
        return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()

    def assert_build_and_validate_reject_feed(self, feed, message):
        with self.assertRaisesRegex(ValueError, message):
            release_feed.build(RELEASE_ID, COMMIT, self.files, feed)
        with self.assertRaisesRegex(ValueError, message):
            release_feed.validate(self.release_feed_bytes_with_feed(feed))

    def test_build_and_validate_reject_xml_size_that_differs_from_public_inventory(self):
        endpoint = "browser/daylight/WINNT/x86_64/update.xml"
        size = str(len(MAR_BYTES["windows"]))
        changed = self.changed_feed(endpoint, f'size="{size}"', f'size="{int(size) + 1}"')
        self.assert_build_and_validate_reject_feed(changed, "size")

    def test_build_and_validate_reject_mismatched_mac_universal_endpoint_data(self):
        endpoint = "browser/daylight/Darwin/x86_64/update.xml"
        changed = self.changed_feed(
            endpoint,
            'buildID="' + BUILD_IDS["mac"] + '"',
            'buildID="20261219060300"',
        )
        self.assert_build_and_validate_reject_feed(changed, "universal")

    def test_build_and_validate_reject_inconsistent_per_platform_gecko(self):
        endpoint = "browser/daylight/Linux/x86_64/update.xml"
        changed = self.changed_feed(
            endpoint,
            'appVersion="163.0" platformVersion="163.0"',
            'appVersion="164.0" platformVersion="164.0"',
        )
        self.assert_build_and_validate_reject_feed(changed, "Gecko")

    def test_file_inventory_uses_the_same_mar_bytes_as_update_xml(self):
        names = {
            "linux": "floorp-daylight-linux-full.mar",
            "windows": "floorp-daylight-windows-full.mar",
            "mac": "floorp-daylight-mac-full.mar",
        }
        endpoints = {
            "linux": "browser/daylight/Linux/x86_64/update.xml",
            "windows": "browser/daylight/WINNT/x86_64/update.xml",
            "mac": "browser/daylight/Darwin/x86_64/update.xml",
        }
        for target, name in names.items():
            with self.subTest(target=target):
                data = MAR_BYTES[target]
                self.assertEqual(self.files[name], [len(data), "sha256:" + hashlib.sha256(data).hexdigest()])
                offer = update_feed.parse_offer(self.feed["endpoints"][endpoints[target]]["xml"].encode())
                self.assertEqual(offer["patchSize"], str(len(data)))
                self.assertEqual(offer["patchHash"], hashlib.sha512(data).hexdigest())

    def test_proof_name_is_exact_and_numeric(self):
        self.assertEqual(
            release_feed.proof_name(RELEASE_ID),
            "daylight-feed-proof-v1-123456789.json",
        )
        for value in (0, -1, True, "123456789", 1.5):
            with self.subTest(value=value), self.assertRaises(ValueError):
                release_feed.proof_name(value)

    def test_consumer_interface_fixture_matches_the_builder(self):
        fixture = Path(__file__).with_name("fixtures") / "daylight-update-feed.json"
        self.assertEqual(fixture.read_bytes(), self.raw)
        self.assertEqual(release_feed.validate(fixture.read_bytes()), json.loads(self.raw))


if __name__ == "__main__":
    unittest.main()
