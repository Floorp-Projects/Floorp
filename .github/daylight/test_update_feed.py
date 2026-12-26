# SPDX-License-Identifier: MPL-2.0
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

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
OLDER_BUILD_ID = "20261219055900"
OLDER_BUILD_ID2 = "019afa11-3456-7123-8123-012345678900"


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

    def test_apply_updates_older_feed_and_leaves_uncovered_platform_unchanged(self):
        feed = feed_fixture(self.root)
        repo = Path(self.tmp.name) / "repo"
        endpoint = repo / "browser/daylight/WINNT/x86_64/update.xml"
        endpoint.parent.mkdir(parents=True)
        older = update_xml(
            "windows",
            machine="12.21.6-daylight.1",
            build_id=OLDER_BUILD_ID,
            build_id2=OLDER_BUILD_ID2,
        )
        self.assertNotEqual(OLDER_BUILD_ID, BUILD_IDS["windows"])
        self.assertNotEqual(OLDER_BUILD_ID2, BUILD_ID2["windows"])
        self.assertIn(f'appVersion="{GECKO}" platformVersion="{GECKO}"', older)
        endpoint.write_text(older)
        uncovered = repo / "browser/daylight/Linux/aarch64/update.xml"
        uncovered.parent.mkdir(parents=True)
        uncovered.write_text("foreign but unmanaged aarch64 feed\n")

        changed = update_feed.apply(repo, feed)
        self.assertEqual(set(changed), ENDPOINTS)
        self.assertEqual(endpoint.read_text(), update_xml("windows"))
        self.assertEqual(uncovered.read_text(), "foreign but unmanaged aarch64 feed\n")

        self.assertEqual(update_feed.apply(repo, feed), [])

    def test_apply_refuses_stale_conflicting_or_foreign_offers(self):
        feed = feed_fixture(self.root)
        endpoint = "browser/daylight/WINNT/x86_64/update.xml"
        older = update_xml("windows", machine="12.21.6-daylight.1")
        wrong_host = older.replace(
            "https://github.com/Floorp-Projects/Floorp/releases/download/",
            "https://example.invalid/download/",
        )
        wrong_asset = older.replace("floorp-daylight-windows-full.mar",
                                    "floorp-daylight-linux-full.mar")
        wrong_channel = older.replace('appVersion2="12.21.6-daylight.1"',
                                      'appVersion2="12.21.6"')
        cases = [
            (update_xml("windows", machine="12.21.6-daylight.3"), "Stale"),
            (update_xml("windows", data=b"conflicting signed mar"), "conflicts"),
            ("not xml", "foreign or malformed"),
            ("<updates>foreign nonempty text</updates>", "foreign or malformed"),
            (wrong_host, "foreign or malformed"),
            (wrong_asset, "foreign or malformed"),
            (wrong_channel, "foreign or malformed"),
        ]
        for index, (content, message) in enumerate(cases):
            repo = Path(self.tmp.name) / f"repo-negative-{index}"
            target = repo / endpoint
            target.parent.mkdir(parents=True)
            target.write_text(content)
            before = target.read_bytes()
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                update_feed.apply(repo, feed)
            self.assertEqual(target.read_bytes(), before)

    def test_atomic_write_does_not_follow_a_temporary_path_symlink(self):
        directory = Path(self.tmp.name) / "atomic"
        directory.mkdir()
        target = directory / "update.xml"
        outside = Path(self.tmp.name) / "outside.xml"
        outside.write_bytes(b"outside")
        temporary = target.with_name(target.name + ".tmp-daylight")
        temporary.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "temporary"):
            update_feed.atomic_write(target, b"new offer")
        self.assertEqual(outside.read_bytes(), b"outside")
        self.assertFalse(target.exists())

    def test_push_feed_from_exact_empty_feeds_retries_race_and_preserves_channels(self):
        feed = feed_fixture(self.root)
        base = Path(self.tmp.name) / "base"
        remote = Path(self.tmp.name) / "remote.git"
        subprocess.run(["git", "init", "--bare", remote], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "init", base], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", base, "config", "user.name", "Fixture"], check=True)
        subprocess.run(["git", "-C", base, "config", "user.email", "fixture@example.test"], check=True)
        (base / "README.md").write_text("updates\n")
        for endpoint in (*ENDPOINTS, update_feed.UNSUPPORTED):
            empty = base / endpoint
            empty.parent.mkdir(parents=True, exist_ok=True)
            empty.write_bytes(EMPTY_OFFER)
        subprocess.run(["git", "-C", base, "add", "README.md", *ENDPOINTS, update_feed.UNSUPPORTED], check=True)
        subprocess.run(["git", "-C", base, "commit", "-m", "initial"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", base, "branch", "-M", "main"], check=True)
        subprocess.run(["git", "-C", base, "remote", "add", "origin", str(remote)], check=True)
        subprocess.run(["git", "-C", base, "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL)

        original_apply = update_feed.apply
        raced = False

        def race(repo, current):
            nonlocal raced
            changed = original_apply(repo, current)
            if not raced:
                raced = True
                other = Path(self.tmp.name) / "other"
                subprocess.run(["git", "clone", "--branch", "main", remote, other], check=True, stdout=subprocess.DEVNULL)
                subprocess.run(["git", "-C", other, "config", "user.name", "Fixture"], check=True)
                subprocess.run(["git", "-C", other, "config", "user.email", "fixture@example.test"], check=True)
                stable = other / "browser/stable/WINNT/x86_64/update.xml"
                stable.parent.mkdir(parents=True)
                stable.write_text("stable update\n")
                subprocess.run(["git", "-C", other, "add", "browser/stable/WINNT/x86_64/update.xml"], check=True)
                subprocess.run(["git", "-C", other, "commit", "-m", "stable"], check=True, stdout=subprocess.DEVNULL)
                subprocess.run(["git", "-C", other, "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL)
            return changed

        with patch.object(update_feed, "apply", race):
            result = update_feed.push(feed, Path(self.tmp.name) / "push", str(remote), "unused")

        self.assertEqual(result["status"], "updated")
        self.assertEqual(set(result["endpoints"]), ENDPOINTS)
        check = Path(self.tmp.name) / "check"
        subprocess.run(["git", "clone", "--branch", "main", remote, check], check=True, stdout=subprocess.DEVNULL)
        self.assertEqual((check / "browser/stable/WINNT/x86_64/update.xml").read_text(), "stable update\n")
        for endpoint in ENDPOINTS:
            self.assertEqual((check / endpoint).read_bytes(), feed["endpoints"][endpoint]["xml"].encode())
        self.assertEqual((check / update_feed.UNSUPPORTED).read_bytes(), EMPTY_OFFER)
        head = subprocess.check_output(["git", "-C", check, "rev-parse", "HEAD"], text=True).strip()
        self.assertEqual(result["commit"], head)
        repeated = update_feed.push(feed, Path(self.tmp.name) / "push-repeat", str(remote), "unused")
        self.assertEqual(repeated["status"], "noop")
        self.assertEqual(repeated["commit"], head)
        self.assertEqual(repeated["endpoints"], [])
        self.assertEqual(subprocess.check_output(["git", "-C", check, "rev-parse", "HEAD"], text=True).strip(), head)

    def test_uncovered_linux_aarch64_feed_must_exist_as_an_empty_offer(self):
        repo = Path(self.tmp.name) / "unsupported-shape"
        endpoint = repo / "browser/daylight/Linux/aarch64/update.xml"
        endpoint.parent.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "Linux aarch64"):
            update_feed.check_unsupported(repo)
        endpoint.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "Linux aarch64"):
            update_feed.check_unsupported(repo)
        endpoint.write_bytes(b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n')
        update_feed.check_unsupported(repo)
        endpoint.write_text(update_xml("linux"))
        with self.assertRaisesRegex(ValueError, "Linux aarch64"):
            update_feed.check_unsupported(repo)

    def test_endpoint_paths_cannot_escape_the_update_repository(self):
        feed = feed_fixture(self.root)
        repo = Path(self.tmp.name) / "symlink-repo"
        outside = Path(self.tmp.name) / "outside-browser"
        outside.mkdir()
        endpoint = outside / "daylight/Linux/aarch64/update.xml"
        endpoint.parent.mkdir(parents=True)
        endpoint.write_bytes(b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n')
        repo.mkdir()
        (repo / "browser").symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "escapes"):
            update_feed.check_unsupported(repo)
        with self.assertRaisesRegex(ValueError, "escapes"):
            update_feed.apply(repo, feed)

    def test_push_refuses_a_non_empty_uncovered_linux_aarch64_feed(self):
        feed = feed_fixture(self.root)
        base = Path(self.tmp.name) / "base-unsupported"
        remote = Path(self.tmp.name) / "remote-unsupported.git"
        subprocess.run(["git", "init", "--bare", remote], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "init", base], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", base, "config", "user.name", "Fixture"], check=True)
        subprocess.run(["git", "-C", base, "config", "user.email", "fixture@example.test"], check=True)
        unsupported = base / "browser/daylight/Linux/aarch64/update.xml"
        unsupported.parent.mkdir(parents=True)
        unsupported.write_text(update_xml("linux"))
        subprocess.run(["git", "-C", base, "add", "browser/daylight/Linux/aarch64/update.xml"], check=True)
        subprocess.run(["git", "-C", base, "commit", "-m", "foreign aarch64"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", base, "branch", "-M", "main"], check=True)
        subprocess.run(["git", "-C", base, "remote", "add", "origin", str(remote)], check=True)
        subprocess.run(["git", "-C", base, "push", "origin", "main"], check=True, stdout=subprocess.DEVNULL)

        with self.assertRaisesRegex(ValueError, "Linux aarch64"):
            update_feed.push(feed, Path(self.tmp.name) / "push-unsupported", str(remote), "unused")
        check = Path(self.tmp.name) / "check-unsupported"
        subprocess.run(["git", "clone", "--branch", "main", remote, check], check=True, stdout=subprocess.DEVNULL)
        self.assertFalse((check / "browser/daylight/WINNT/x86_64/update.xml").exists())

    def test_verify_public_endpoints_requires_exact_xml_bytes(self):
        feed = feed_fixture(self.root)
        expected = feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]["xml"].encode()
        self.assertTrue(update_feed.endpoint_matches(expected, feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]))
        self.assertFalse(update_feed.endpoint_matches(expected + b"\n", feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]))
        self.assertFalse(update_feed.endpoint_matches(b"not xml", feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]))
        entity = b'<?xml version="1.0"?><!DOCTYPE updates [<!ENTITY x "boom">]><updates />'
        with self.assertRaisesRegex(ValueError, "foreign or malformed"):
            update_feed.parse_offer(entity)
        self.assertFalse(update_feed.endpoint_matches(entity, feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]))

    def test_verify_public_endpoint_hash_is_checked_without_xml_parsing(self):
        feed = feed_fixture(self.root)
        entry = feed["endpoints"]["browser/daylight/WINNT/x86_64/update.xml"]
        expected = entry["xml"].encode()
        with patch.object(update_feed.ET, "fromstring", side_effect=AssertionError("public XML parsed")):
            self.assertTrue(update_feed.endpoint_matches(expected, entry))
            self.assertFalse(update_feed.endpoint_matches(expected + b"\n", entry))

        mismatched = dict(entry)
        replacement = "0" if entry["sha256"][7] != "0" else "1"
        mismatched["sha256"] = entry["sha256"][:7] + replacement + entry["sha256"][8:]
        self.assertNotEqual(mismatched["sha256"], entry["sha256"])
        self.assertFalse(update_feed.endpoint_matches(expected, mismatched))

    def test_verify_public_uses_a_non_python_user_agent(self):
        feed = feed_fixture(self.root)
        calls = []

        class Response:
            status = 200

            def __init__(self, raw):
                self.raw = raw

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit):
                return self.raw

        def open_capture(request, timeout):
            calls.append(request)
            endpoint = request.full_url.split("?")[0].removeprefix(update_feed.PUBLIC)
            if endpoint == update_feed.UNSUPPORTED:
                return Response(b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n')
            return Response(feed["endpoints"][endpoint]["xml"].encode())

        with patch("urllib.request.urlopen", open_capture):
            self.assertTrue(update_feed.verify_public(feed, attempts=1, sleeper=lambda _: None))
        self.assertEqual(len(calls), len(ENDPOINTS) + 1)
        self.assertIn(update_feed.PUBLIC + update_feed.UNSUPPORTED,
                      [request.full_url.split("?")[0] for request in calls])
        for request in calls:
            self.assertNotEqual(request.get_header("User-agent"), "Python-urllib/3.11")
            self.assertIn("Floorp-Daylight-update-verifier", request.get_header("User-agent"))

        def foreign_unsupported(request, timeout):
            endpoint = request.full_url.split("?")[0].removeprefix(update_feed.PUBLIC)
            if endpoint == update_feed.UNSUPPORTED:
                return Response(update_xml("linux").encode())
            return Response(feed["endpoints"][endpoint]["xml"].encode())

        with patch("urllib.request.urlopen", foreign_unsupported), self.assertRaises(TimeoutError):
            update_feed.verify_public(feed, attempts=1, sleeper=lambda _: None)

    def test_verify_public_retries_until_every_endpoint_converges(self):
        feed = feed_fixture(self.root)
        windows = "browser/daylight/WINNT/x86_64/update.xml"
        attempts = []
        sleeps = []

        class Response:
            status = 200

            def __init__(self, raw):
                self.raw = raw

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit):
                return self.raw

        def flaky(request, timeout):
            endpoint = request.full_url.split("?")[0].removeprefix(update_feed.PUBLIC)
            if endpoint == windows:
                attempts.append(int(request.full_url.rsplit("attempt=", 1)[1]))
                if len(attempts) == 1:
                    return Response(b"stale cache")
            if endpoint == update_feed.UNSUPPORTED:
                return Response(b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n')
            return Response(feed["endpoints"][endpoint]["xml"].encode())

        with patch("urllib.request.urlopen", flaky):
            self.assertTrue(update_feed.verify_public(feed, attempts=2, delay=7, sleeper=sleeps.append))
        self.assertEqual(attempts, [1, 2])
        self.assertEqual(sleeps, [7])


if __name__ == "__main__":
    unittest.main()
