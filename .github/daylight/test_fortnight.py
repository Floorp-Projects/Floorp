# SPDX-License-Identifier: MPL-2.0
import copy
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import fortnight as f


class Publication(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2027, 1, 2, 6, 5, 10, tzinfo=timezone.utc)
        self.last = dict(id=1, tag_name="v12.21.6-daylight.1", draft=False,
                         published_at="2026-12-19T06:05:10Z", prerelease=True, immutable=True)
        self.draft = dict(id=2, name="Floorp Daylight 12.21.6-daylight.2",
                          tag_name="v12.21.6-daylight.2", draft=True, prerelease=True,
                          body="Preview", target_commitish="a"*40, assets=[
                              dict(id=i, name=n, size=50, state="uploaded", digest="sha256:"+"1"*64)
                              for i, n in enumerate(sorted(f.FILES), 1)])
        self.plan = f.proposal(self.last, self.draft)
        self.writes = []
        self.busy = False
        self.enterContext(patch.object(f, "api", self.api))
        self.downloads = self.enterContext(patch.object(f, "verify_downloads"))

    def api(self, path, body=None):
        if body is not None:
            self.writes.append((path, body))
            self.draft.update(draft=False, immutable=True, published_at=self.now.isoformat())
        if path.startswith("releases?"):
            return [self.draft, self.last]
        if path == "releases/1":
            return self.last
        if path == "releases/latest":
            return dict(id=3, tag_name="v12.21.6", prerelease=False, assets=[])
        if path in ("releases/2", "releases/tags/v12.21.6-daylight.2"):
            return self.draft
        if path.startswith("actions/workflows/"):
            if "status=" in path:
                return {"workflow_runs": []}
            return {"workflow_runs": [{"status": "queued" if self.busy else "completed"}]}
        return {"branches/main": {"commit": {"sha": "main"}},
                "git/matching-refs/tags/v12.21.6-daylight.2": [],
                "git/ref/tags/v12.21.6-daylight.2": {"object": {"sha": "a"*40}},
                "compare/"+"a"*40+"...main": {"status": "ahead"}}[path]

    def test_boundary_and_duplicate(self):
        f.run(self.now - timedelta(seconds=1), self.plan, "main", True)
        self.assertFalse(self.writes)
        self.assertTrue(f.run(self.now, self.plan, "main"))
        self.assertFalse(self.writes)
        f.run(self.now, self.plan, "main", True)
        f.run(self.now, self.plan, "main", True)
        self.downloads.assert_called_once_with(self.plan["files"])
        self.assertEqual(self.writes, [("releases/2", dict(
            draft=False, prerelease=True, make_latest="false"))])


    def test_feed_asset_modes_keep_manual_strict_and_automatic_complete(self):
        feed_asset = dict(id=7, name=f.FEED_ASSET, size=100, state="uploaded",
                          digest="sha256:" + "2" * 64)
        automatic = self.draft | {"assets": [*self.draft["assets"], feed_asset]}
        with self.assertRaisesRegex(ValueError, "Unexpected or incomplete asset"):
            f.proposal(self.last, automatic)
        legacy = f.proposal(self.last, self.draft, optional_feed=True)
        self.assertEqual(legacy["files"].keys(), f.FILES)
        optional = f.proposal(self.last, automatic, optional_feed=True)
        required = f.proposal(self.last, automatic, feed_asset=True)
        self.assertEqual(len(optional["files"]), 7)
        self.assertEqual(required, optional)
        with self.assertRaisesRegex(ValueError, "release feed"):
            f.proposal(self.last, self.draft, feed_asset=True)
        with self.assertRaisesRegex(ValueError, "Conflicting feed asset modes"):
            f.proposal(self.last, automatic, feed_asset=True, optional_feed=True)

    def test_automatic_publication_verifies_the_release_feed_download(self):
        feed_asset = dict(id=7, name=f.FEED_ASSET, size=100, state="uploaded",
                          digest="sha256:" + "2" * 64)
        self.draft["assets"].append(feed_asset)
        plan = f.proposal(self.last, self.draft, feed_asset=True)
        f.run(self.now, plan, "main", True, feed_asset=True)
        self.downloads.assert_called_once_with(plan["files"])
        self.assertIn(f.FEED_ASSET, self.downloads.call_args.args[0])
        self.assertEqual(len(self.writes), 1)

    def test_publication_race(self):
        def race(path, body=None):
            response = self.api(path, body)
            return response | {"body": "edited"} if body else response

        with patch.object(f, "api", race), self.assertRaisesRegex(ValueError, "Published metadata"):
            f.run(self.now, self.plan, "main", True)
        self.assertEqual(len(self.writes), 1)

    def test_public_get_race_and_next_check(self):
        def race(path, body=None):
            response = self.api(path, body)
            return response | {"body": "edited"} if path.startswith("releases/tags/") else response

        with patch.object(f, "api", race):
            for publish in (True, False):
                with self.assertRaisesRegex(ValueError, "Published metadata"):
                    f.run(self.now, self.plan, "main", publish)
        self.assertEqual(len(self.writes), 1)

    def test_lost_response(self):
        def lost(path, body=None):
            result = self.api(path, body)
            if body:
                raise TimeoutError
            return result

        with patch.object(f, "api", lost), self.assertRaises(TimeoutError):
            f.run(self.now, self.plan, "main", True)
        self.assertIsNone(f.run(self.now, self.plan, "main", True))
        self.assertEqual(len(self.writes), 1)

    def test_invalid_drafts(self):
        for change in [dict(tag_name="v12.21.7"), dict(prerelease=False), dict(draft=False),
                       dict(tag_name=self.last["tag_name"]), dict(assets=self.draft["assets"][1:]),
                       dict(assets=self.draft["assets"]*2), dict(target_commitish="main")]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                f.proposal(self.last, self.draft | change)

    def test_refuse_missing_or_changed_approval(self):
        for plan in [{}, self.plan | {"previous": 7}, self.plan | {"commit": "b"*40}]:
            with self.assertRaises(ValueError):
                f.run(self.now, plan, "main", True)
        self.assertFalse(self.writes)

    def test_stable_priority_and_stale_head(self):
        for busy in (True, False):
            self.busy = busy
            with self.assertRaises(ValueError):
                f.run(self.now, self.plan, "main" if busy else "old", True)
        self.downloads.assert_not_called()
        self.assertFalse(self.writes)

    def test_stable_priority_finds_active_runs_outside_the_recent_page(self):
        for status in ("in_progress", "queued", "requested", "waiting", "pending"):
            with self.subTest(status=status):
                def api(path, body=None):
                    if f"status={status}" in path:
                        return {"workflow_runs": [{"status": status}]}
                    if path.startswith("actions/workflows/"):
                        return {"workflow_runs": [{"status": "completed"}] * 100}
                    return self.api(path, body)

                with patch.object(f, "api", api), self.assertRaisesRegex(ValueError, "Stable has priority"):
                    f.preflight("main", self.plan)

    def test_recheck_after_download(self):
        def change(_):
            self.draft["assets"][0]["id"] = 999
        self.downloads.side_effect = change
        with self.assertRaises(ValueError):
            f.run(self.now, self.plan, "main", True)
        self.assertFalse(self.writes)

    def test_corrupt_download(self):
        with patch("subprocess.run"):
            with self.assertRaises(ValueError):
                original_download(copy.deepcopy(self.plan["files"]))
        self.assertFalse(self.writes)


original_download = f.verify_downloads
