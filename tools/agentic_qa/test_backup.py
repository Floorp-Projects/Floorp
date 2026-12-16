# SPDX-License-Identifier: MPL-2.0
"""Synthetic evidence tests for tab backup. These never run a browser."""
from copy import deepcopy
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

import backup
from cases import OPERATIONS, PR, STABLE, discover
import contract
import local_pages
import product
from test_cases import PATHS, TRACKED, matrix
from test_contract import TARGET, plan_for, simulated_case


CASE = TRACKED["workspaces.recent-backup"]
UPGRADE = TRACKED["workspaces.upgrade-workspace-backup"]
FIRST, LAST = "http://127.0.0.1:9001/first", "http://127.0.0.1:9001/last"


class Backup(unittest.TestCase):
    def test_fixture_serves_named_local_pages(self):
        with local_pages.serve() as pages:
            first = urlsplit(pages.first)
            self.assertEqual(first.hostname, "127.0.0.1")
            client = HTTPConnection(first.hostname, first.port, timeout=5)
            self.addCleanup(client.close)
            urls = [(pages.first, "First"), (pages.last, "Last"), (pages.other, "Other")]
            urls.extend((pages.first.removesuffix("first") + name.lower(), name)
                        for name in ("Closed", "Left", "Right", "One", "Two"))
            for url, name in urls:
                page = urlsplit(url)
                self.assertEqual(page.netloc, first.netloc)
                client.request("GET", page.path)
                response = client.getresponse()
                self.assertEqual(response.status, 200)
                html = response.read().decode()
                self.assertIn(f"<title>{name}</title>", html)
                self.assertEqual('href="last"' in html, name == "First")
            client.request("GET", "/")
            self.assertEqual(client.getresponse().status, 404)
            self.assertEqual(pages.visits, [url for url, _ in urls])

    def test_fresh_cache_cannot_demonstrate_an_immediate_flush(self):
        client, click = Mock(), Mock()
        pages = local_pages.Pages(FIRST, LAST, "other", [FIRST, LAST])
        client.command.side_effect = [{"value": "hub"}, {"handle": "tab"}, {}, {"value": True},
                                      {"value": LAST}]
        client.script.side_effect = [1280, True, False]
        with patch("backup.controls", return_value=(Mock(return_value=True), Mock(), click, Mock())), \
                self.assertRaisesRegex(backup.ControlUnavailable, "missing-stale-history"):
            backup.save(client, pages, Mock())
        self.assertEqual([call.args[0] for call in click.call_args_list], ["follow-local-link"])
        client.context.assert_called_with("chrome")

    def test_container_profile_preserves_an_intentional_blank_entry(self):
        import browser
        item = TRACKED["workspaces.container-history"]
        self.assertTrue(item["required"])
        self.assertEqual(set(item["targets"]), STABLE)
        self.assertEqual(set(item["modes"]), {"pr", "stable"})
        with tempfile.TemporaryDirectory() as root, patch.object(tempfile, "tempdir", root), local_pages.serve() as pages:
            profile, record, checksum = local_pages.container_profile(pages)
            self.assertEqual(record.parent, profile / "workspaces" / "backup")
            self.assertRegex(record.name, r"^backup-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\.jsonlz4$")
            data = record.read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), checksum)
            window, = browser.session.decode(data)["windows"]
            tab, = window["tabs"]
            self.assertTrue(tab["isSelected"])
            self.assertEqual((tab["userContextId"], tab["state"]["userContextId"], tab["state"]["index"]), (1, 1, 3))
            self.assertEqual([e["url"] for e in tab["state"]["entries"]], ["about:blank", pages.first, pages.last])

    def test_stale_history_drives_the_visible_backup_button(self):
        client, click, capture = Mock(), Mock(), Mock()
        pages = local_pages.Pages(FIRST, LAST, "other", [FIRST, LAST])
        client.command.side_effect = [{"value": "hub"}, {"handle": "tab"}, {}, {"value": True},
                                      {"value": LAST}, {}]
        client.script.side_effect = [1280, True, True, "backup-desc-123"]
        with patch("backup.controls", return_value=(Mock(return_value=True), Mock(), click, Mock(return_value=900))), \
                patch("backup.time.monotonic", side_effect=[1, 1.25]):
            self.assertEqual(backup.save(client, pages, capture), ("backup-desc-123", 250))
        capture.assert_called_once_with(900, 1280)
        self.assertEqual([call.args[0] for call in click.call_args_list], ["follow-local-link", "backup-now"])
        client.context.assert_called_with("chrome")

    def test_late_backup_is_blocked_before_waiting_for_a_record(self):
        client, click, capture = Mock(), Mock(), Mock()
        pages = local_pages.Pages(FIRST, LAST, "other", [FIRST, LAST])
        client.command.side_effect = [{"value": "hub"}, {"handle": "tab"}, {}, {"value": True},
                                      {"value": LAST}, {}]
        client.script.side_effect = [1280, True, True, "backup-desc-123"]
        with patch("backup.controls", return_value=(Mock(return_value=True), Mock(), click, Mock(return_value=900))), \
                patch("backup.time.monotonic", side_effect=[1, 6.001]):
            with self.assertRaisesRegex(backup.ControlUnavailable, "backup-click-window-exceeded"):
                backup.save(client, pages, capture)
        self.assertEqual(client.script.call_count, 3)
        capture.assert_called_once_with(900, 1280)
        self.assertEqual([call.args[0] for call in click.call_args_list], ["follow-local-link", "backup-now"])
        client.context.assert_called_with("chrome")

    def test_packaged_reopen_keeps_both_history_boundaries(self):
        item = TRACKED["workspaces.reopen-recent-backup"]
        self.assertTrue(item["required"])
        self.assertEqual(item["modes"], ["pr"])
        self.assertEqual(item["automation"], "manual")
        self.assertEqual(set(item["targets"]), set(CASE["targets"]))
        self.assertIn("Close the source tab", item["steps"][2])
        self.assertIn("Reopen tabs on that same manual record", item["steps"][2])
        for expected in ("Last at index 2", "First with Back disabled", "Forward disabled", "no extra blank"):
            self.assertIn(expected, item["expect"]["criterion"])

    def test_required_workspace_switch_after_restart(self):
        item = TRACKED["workspaces.restored-sidebar-workspaces"]
        self.assertTrue(item["required"])
        self.assertEqual(set(item["targets"]), STABLE)
        self.assertEqual(set(item["modes"]), {"pr", "stable"})
        self.assertIn("Switch to B and back to A", item["steps"][2])
        self.assertIn("open Bookmarks from the panel rail", item["steps"][2])
        self.assertIn("without changing the selected URL or tab order", item["expect"]["criterion"])
        self.assertIn("Recently Closed Tabs", item["steps"][3])

    def test_separate_fresh_and_upgraded_workspaces_profiles(self):
        self.assertTrue(CASE["required"] and UPGRADE["required"])
        self.assertEqual((CASE["modes"], set(CASE["targets"])), (["pr"], PR))
        self.assertEqual((UPGRADE["modes"], set(UPGRADE["targets"])), (["stable"], STABLE))
        self.assertEqual((CASE["fixture"], CASE["automation"]), ("fresh", "auto"))
        self.assertEqual((UPGRADE["fixture"], UPGRADE["automation"]), ("previous-stable", "manual"))
        self.assertEqual(CASE["steps"], ["startup", "recent-backup"])
        self.assertFalse(backup.PREFS["floorp.workspaces.enabled"])
        for steps in (["startup", "recent-backup", "tabs"], ["startup", "navigate", "recent-backup"]):
            expected = {key: True for step in steps for key in OPERATIONS[step]}
            with self.subTest(steps=steps), self.assertRaises(ValueError):
                discover(matrix(steps=steps, expect=expected), PATHS)

    def test_published_trial_explicitly_excludes_the_manual_upgrade(self):
        event = Path(self.enterContext(tempfile.TemporaryDirectory())) / "pr.json"
        event.write_text(json.dumps({"pull_request": {"head": {"sha": "a" * 40}}}))
        with patch.dict(os.environ, GITHUB_EVENT_PATH=str(event)), patch.object(
            product.stable, "previous", side_effect=[
                {t: {"head": char * 40} for t in STABLE} for char in "bc"
            ],
        ):
            plan = product.trial("release-trial", 789, 1)
        self.assertNotIn(UPGRADE, plan["cases"])
        self.assertIn(dict(key=UPGRADE["key"], targets=UPGRADE["targets"], required=True,
                           case=contract.digest(UPGRADE)), plan["manual_not_run"])
        with self.assertRaises(ValueError):
            contract.check_plan(plan, contract.digest(plan), 789, 1)

    def test_unconfirmed_upgrade_stays_pending_on_each_candidate(self):
        plan = plan_for("stable")
        plan["cases"].append(UPGRADE)
        plan["order"].append(UPGRADE["key"])
        plan["audit"]["digest"] = contract.digest(plan["cases"])
        contract.check_plan(plan, contract.digest(plan), plan["run"], plan["attempt"])
        roots = {}
        for target, build in plan["candidates"].items():
            root = Path(self.enterContext(tempfile.TemporaryDirectory()))
            roots[target] = root
            rows = [simulated_case(root, item, build, n, plan)
                    for n, item in enumerate(plan["cases"]) if item["automation"] == "auto"]
            contract.record(plan, target, rows, root)
        report, pending = contract.inspect_results(plan, roots)
        self.assertEqual({r["target"] for r in report["results"] if r["status"] == "manual-required"}, STABLE)
        self.assertCountEqual(pending, [contract.digest(contract.binding(plan, t, UPGRADE)) for t in STABLE])
        with self.assertRaises(contract.MissingConfirmation):
            contract.aggregate(plan, roots)

    def test_url_without_matching_active_history_is_not_enough(self):
        def check(*urls, index=2, url=LAST, duplicate=False):
            tab = dict(url=url, state=dict(index=index, entries=[dict(url=u) for u in urls]))
            data = dict(windows=[dict(tabs=[tab])] * (1 + duplicate))
            return backup.history(data, FIRST, LAST) == backup.EXPECTED_HISTORY
        self.assertTrue(check(FIRST, LAST))
        self.assertFalse(check(FIRST, index=1))
        self.assertFalse(check(LAST, index=1))
        self.assertFalse(check(LAST, FIRST))
        self.assertFalse(check(FIRST, LAST, index=1))
        self.assertFalse(check(FIRST, LAST, index=2.0))
        self.assertFalse(check(FIRST, LAST, url=FIRST))
        self.assertFalse(check(FIRST, LAST, duplicate=True))

    def test_only_the_manual_tabs_file_shown_in_settings_counts(self):
        profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        folder = profile / "workspaces" / "backup"
        folder.mkdir(parents=True)
        record = folder / "backup-first.jsonlz4"
        name = "backup-desc-" + record.name
        def read(label):
            return backup.read_manual(profile, label, Path.read_bytes, json.loads)
        for kind, mode in [("auto", "tabs"), ("manual", "workspaces"), ("pre-restore", "tabs")]:
            record.write_text(json.dumps(dict(kind=kind, mode=mode)))
            with self.assertRaises(backup.Mismatch):
                read(name)
        data = dict(kind="manual", mode="tabs")
        record.write_text(json.dumps(data))
        self.assertEqual(read(name), (data, hashlib.sha256(record.read_bytes()).hexdigest()))
        for wrong in (name + "-old", "backup-desc-../" + record.name, record.name):
            with self.assertRaises(backup.Mismatch):
                read(wrong)

    def test_backup_proof_binds_two_screens_and_the_file_after_quit(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        plan = plan_for()
        plan["cases"].append(CASE)
        plan["order"].append(CASE["key"])
        plan["audit"]["digest"] = contract.digest(plan["cases"])
        contract.check_plan(plan, contract.digest(plan), plan["run"], plan["attempt"])
        row = simulated_case(root, CASE, plan["candidates"][TARGET], 0, plan)
        contract.record(plan, TARGET, [row], root)
        log = root / "0.json"
        original = contract.read_json(log)
        event = original["events"][2]
        original["events"].append({"persisted_backup_sha256": event["backup_sha256"]})
        original["duration_ms"] = row["duration_ms"] = 2 * backup.CLICK_WINDOW_MS

        def check(value):
            log.write_bytes(contract.canonical(value))
            row["evidence"][log.name] = contract.proof_file(root, log.name)
            contract.check_proof(row, CASE, root, set(), {}, contract.binding(plan, TARGET, CASE))
        check(original)
        boundary = deepcopy(original)
        boundary["events"][2]["backup_click_ms"] = backup.CLICK_WINDOW_MS
        check(boundary)
        original["duration_ms"] = row["duration_ms"] = 1
        with self.assertRaises(ValueError):
            check(original)
        original["duration_ms"] = row["duration_ms"] = 2 * backup.CLICK_WINDOW_MS
        for mutate in (
            lambda e: e.pop(),
            lambda e: e[-1].update(persisted_backup_sha256="a" * 64),
            lambda e: e[2].pop("backup_sha256"),
            lambda e: e[2].pop("cached_before_save"),
            lambda e: e[2].update(cached_before_save="last"),
            lambda e: e[2].update(navigation="direct"),
            lambda e: e[2].update(viewport_css_px=True),
            lambda e: e[2].update(page="0-2.png"),
            lambda e: e[2].update(backup_click_ms=0),
            lambda e: e[2].update(backup_click_ms=backup.CLICK_WINDOW_MS + 1),
            lambda e: e[2]["history"].update(entries=["first"], index=1),
            lambda e: e[2]["history"].update(index=2.0),
            lambda e: e[2]["observed"].update(current_history=False),
        ):
            bad = deepcopy(original)
            mutate(bad["events"])
            with self.subTest(events=bad["events"]), self.assertRaises(ValueError):
                check(bad)
        (root / "0-page.png").write_bytes((root / "0-2.png").read_bytes())
        original["screens"]["0-page.png"] = row["evidence"]["0-page.png"] = row["evidence"]["0-2.png"]
        with self.assertRaises(ValueError):
            check(original)
