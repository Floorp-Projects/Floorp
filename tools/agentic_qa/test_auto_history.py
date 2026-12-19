# SPDX-License-Identifier: MPL-2.0
"""Synthetic adapters for the history runner. These are not package observations."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import auto_history as h
import contract
import local_pages


PAGES = local_pages.Pages("http://127.0.0.1/first", "http://127.0.0.1/last", "http://127.0.0.1/other", [])
HUB = "about:hub#/features/backup"
HASH = "c" * 64


def tab(url, selected=False, hidden=False, workspace=None):
    return dict(url=url, selected=selected, hidden=hidden, workspace=workspace,
                label=url.rsplit("/", 1)[-1].title())


def sample(key, index):
    entries = [PAGES.first, PAGES.last]
    if key == h.CONTAINER:
        entries.insert(0, "about:blank")
    stop = dict(panel="panel-1", urls=entries, index=index, container=1, principalContainer=1,
                back=index > 1, navBack=index > 1, forward=index < len(entries), navForward=index < len(entries))
    tabs = [tab(HUB), tab(entries[index-1], selected=True)]
    if key == h.UPGRADE:
        tabs.append(tab(PAGES.other))
    return stop, tabs


class HistoryTests(unittest.TestCase):
    def test_seed_opens_new_history_and_rejects_a_contaminated_start(self):
        for clean in (True, False):
            client = Mock()
            client.script.side_effect = [True, clean]
            with patch.object(h.browser, "_bind_start_tab"), patch.object(
                    h, "controls", return_value=(None, Mock(), None, None)), patch.object(h, "_flush") as flush:
                if clean:
                    h._seed_workspace(client, "First", PAGES.first)
                else:
                    with self.assertRaisesRegex(h.Mismatch, "workspace-seed-history"):
                        h._seed_workspace(client, "First", PAGES.first)
                flush.assert_called_once_with(client)
            client.navigate.assert_not_called()
            create, check = client.script.call_args_list
            self.assertIn("gb.addTab(arguments[0]", create.args[0])
            self.assertIn("gb.removeTab(starter", create.args[0])
            self.assertEqual(create.args[1], PAGES.first)
            self.assertIn("state.entries?.length === 1", check.args[0])
            self.assertEqual(check.args[1], PAGES.first)

    def test_upgraded_seed_checked_before_click_without_repair(self):
        client = Mock()
        client.script.return_value = False
        ctx = SimpleNamespace(pages=PAGES, capture=Mock())
        click = Mock()
        with patch.object(h, "_workspace_pair", return_value=(("a", "b"), {})), patch.object(
                h, "controls", return_value=(None, Mock(), click, None)), patch.object(h, "_flush") as flush:
            with self.assertRaisesRegex(h.Mismatch, "workspace-upgrade-history"):
                h._save_upgrade(ctx, client, ("a", "b"))
            flush.assert_not_called()
        click.assert_not_called()
        client.navigate.assert_not_called()

    def test_extra_blank_is_a_product_failure(self):
        stop, tabs = sample(h.CONTAINER, 3)
        stop["urls"].append("about:blank")
        stop.update(forward=True, navForward=True)
        with patch.object(h, "_tabs", return_value=tabs):
            with self.assertRaisesRegex(h.Mismatch, "wrong-history-extra-blank"):
                h._snapshot(SimpleNamespace(key=h.CONTAINER, pages=PAGES), None, HUB, stop, "panel-1", 3)

    def test_transitions_and_evidence_names(self):
        for key in (h.RECENT, h.UPGRADE, h.CONTAINER):
            with self.subTest(key=key):
                labels, clicks = [], []
                ctx = SimpleNamespace(key=key, pages=PAGES, capture=labels.append)
                steps = [3, 2, 1, 2, 3] if key == h.CONTAINER else [2, 1, 2]
                states, tabs = zip(*(sample(key, i) for i in steps))
                with patch.object(h, "_stop", side_effect=states), patch.object(
                    h, "_tabs", side_effect=tabs
                ), patch.object(h, "_capture", side_effect=lambda c, _, label, *args: c.capture(label)), patch.object(
                    h, "controls", return_value=(None, None, lambda label, _: clicks.append(label), None)
                ):
                    rows = h._walk(ctx, Mock(), HUB)
                initial = dict(visible="First", hidden="Other", after_reset=[])
                result = h._result(ctx, rows, HASH, HASH, "18:20", 41, initial)
                self.assertIn(PAGES.last, result["observed"])
                self.assertIn("18:20", result["observed"])
                self.assertEqual(clicks, ["click-back"]*(len(steps)//2) + ["click-forward"]*(len(steps)//2))
                expected = ["contact"] + contract.CHECKPOINT_VIEWS.get(key, "").split()
                if key == h.RECENT:
                    self.assertEqual(result["stages"], contract.REOPEN_STAGES)
                else:
                    contract.check_stages(key, tuple(result["stages"].items()))
                if key == h.CONTAINER:
                    self.assertNotIn("history", result)
                else:
                    self.assertEqual(result["history"], dict(click_ms=41, saved_sha256=HASH, reopened_sha256=HASH))
                    expected += ["back", "forward"]
                # Two workspace snapshots precede _walk in _upgrade.
                self.assertEqual(labels, [s for s in expected if s not in ("initial", "reset")])

    def test_reject_mismatches_at_source(self):
        for key, mutate in (
            (h.CONTAINER, lambda s, t: s.update(container=0)),
            (h.CONTAINER, lambda s, t: s.update(principalContainer=2)),
            (h.CONTAINER, lambda s, t: s["urls"].pop(0)),
            (h.CONTAINER, lambda s, t: s.update(panel="other")),
            (h.CONTAINER, lambda s, t: t[1].update(selected=False)),
            (h.UPGRADE, lambda s, t: t[2].update(hidden=True)),
            (h.UPGRADE, lambda s, t: t[2].update(label="First")),
            (h.UPGRADE, lambda s, t: t[2].update(url=PAGES.first)),
            (h.RECENT, lambda s, t: t.append(tab(PAGES.last))),
            (h.RECENT, lambda s, t: t.reverse()),
            (h.RECENT, lambda s, t: s.update(index=1)),
            (h.RECENT, lambda s, t: s.update(back=False)),
            (h.RECENT, lambda s, t: s.update(navForward=True)),
            (h.RECENT, lambda s, t: s["urls"].insert(0, "about:blank")),
        ):
            stop, tabs = sample(key, 2)
            mutate(stop, tabs)
            with self.subTest(key=key, mutation=mutate), patch.object(h, "_tabs", return_value=tabs):
                with self.assertRaises(h.Mismatch):
                    h._snapshot(SimpleNamespace(key=key, pages=PAGES), None, HUB, stop, "panel-1", 2)

    def test_hidden_workspace_must_be_distinct(self):
        tabs = [tab(PAGES.first, selected=True, workspace="a"), tab(PAGES.other, hidden=True, workspace="b")]
        with patch.object(h, "_tabs", return_value=tabs):
            self.assertEqual(h._workspace_pair(None, PAGES)[0], ("a", "b"))
            tabs[1].update(workspace="a")
            with self.assertRaises(h.Mismatch):
                h._workspace_pair(None, PAGES)

    def test_container_file_and_change_before_confirm(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(local_pages.tempfile, "mkdtemp", return_value=directory):
                profile, path, saved = local_pages.container_profile(PAGES)
            self.assertEqual(profile, root)
            ctx = SimpleNamespace(key=h.CONTAINER, profile=profile, pages=PAGES)
            record = "backup-desc-" + path.name
            self.assertEqual(h._read(ctx, record), saved)
            with self.assertRaises(h.Mismatch):
                h._read(ctx, "backup-desc-../" + path.name)
            # Simulate a record replacement while the confirmation is open.
            click = Mock()
            with patch.object(h, "_row", return_value="18:20"), patch.object(
                h, "_read", side_effect=[saved, "f"*64]
            ), patch.object(h, "controls", return_value=(None, Mock(), click, None)):
                with self.assertRaisesRegex(h.Mismatch, "changed-during-confirmation"):
                    h._reopen(ctx, None, record, saved, "18:20")
            self.assertEqual(click.call_count, 1)
            self.assertEqual(click.call_args.args[0], "reopen-tabs")

    def test_upgrade_record_binds_both_workspaces(self):
        record = "backup-desc-backup-20261201-000000-abcd1234.jsonlz4"
        ctx = SimpleNamespace(key=h.UPGRADE, profile=Path("unused"), pages=PAGES)
        state = dict(entries=[dict(url=PAGES.first), dict(url=PAGES.last)], index=2)
        source = dict(url=PAGES.last, workspaceId="a", state=state)
        other = dict(url=PAGES.other, workspaceId="b")
        data = dict(mode="workspaces", kind="manual", windows=[dict(tabs=[source, other])])
        with patch.object(h.browser, "_session_bytes", return_value=b"before") as read, patch.object(
                h.browser.session, "decode", return_value=data):
            saved = h._read(ctx, record)
            read.return_value = b"after"
            self.assertNotEqual(saved, h._read(ctx, record))
            other.update(workspaceId="a")
            with self.assertRaisesRegex(h.Mismatch, "workspace-record-tabs"):
                h._read(ctx, record)
            other.update(workspaceId="b")
            state.update(index=1)
            with self.assertRaisesRegex(h.Mismatch, "wrong-saved-history"):
                h._read(ctx, record)
            state["entries"].pop()
            with self.assertRaisesRegex(h.Mismatch, "wrong-saved-history-stale-first"):
                h._read(ctx, record)

    def test_history_menu_must_match_session_order(self):
        ctx = SimpleNamespace(pages=PAGES, capture=Mock())
        client = Mock()
        client.script.side_effect = [None, [PAGES.last, PAGES.first], None]
        row = dict(back=True, index=2, behind=["First"], selected="Last", ahead=[])
        with patch.object(h, "controls", return_value=(None, Mock(), None, None)):
            with self.assertRaisesRegex(h.Mismatch, "history-menu-order"):
                h._capture(ctx, client, "contact", row, False)
        ctx.capture.assert_not_called()
        self.assertIn("hidePopup", client.script.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
