# SPDX-License-Identifier: MPL-2.0
"""Offline control-flow checks for the Notes context-menu scenario."""
from contextlib import nullcontext
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import auto_notes as notes
import browser
from cases import PR, STABLE, _check
from contract import check_stages
from test_cases import TRACKED


KEY = notes.KEY


class NotesContextMenu(unittest.TestCase):
    def test_dispatch_and_candidate_admission(self):
        self.assertIs(browser.scenario_module(KEY), notes)
        candidate = dict(TRACKED[KEY])
        self.assertEqual(candidate["automation"], "browser")
        self.assertIs(candidate["required"], True)
        self.assertEqual(candidate["fixture"], "fresh")
        self.assertEqual(set(candidate["modes"]), {"pr", "stable"})
        self.assertEqual(set(candidate["targets"]), STABLE)
        self.assertEqual(set(candidate["targets"]) & PR, PR)
        self.assertEqual(
            candidate["spec"],
            "browser-features/chrome/common/panel-sidebar/test/chromeSiteBrowserContextMenu.test.ts",
        )
        candidate.pop("source")
        _check(candidate, {candidate["spec"]})
        for invalid in (dict(required=False), dict(automation="manual"), dict(key=KEY + "-typo")):
            with self.assertRaises(ValueError):
                _check(candidate | invalid, {candidate["spec"]})

    def test_rejects_another_case_before_launching(self):
        ctx = SimpleNamespace(key="panel-sidebar.unknown", prefs={}, launch=Mock())
        with self.assertRaisesRegex(ValueError, "Unsupported Notes case"):
            notes.run(ctx)
        ctx.launch.assert_not_called()

    def test_run_uses_one_launch_and_preserves_required_observations(self):
        client = object()
        calls = []

        def open_notes(ctx, opened):
            calls.append("open")
            return True

        def create(opened):
            calls.append("create")

        def note_list(opened):
            calls.append("note-list")
            return True

        def exercise(ctx, opened, stages):
            calls.append("exercise")
            stages.update(menu_open=True, copy_enabled=True, copied=True, cut=True,
                          pasted_once=True, select_all=True, deleted=True,
                          paste_no_formatting=True)

        def page_menu(ctx, opened):
            calls.append("page")
            return True, True

        ctx = SimpleNamespace(
            key=KEY,
            prefs={},
            launch=Mock(side_effect=lambda: nullcontext(client)),
        )
        with patch.object(notes, "open_notes", open_notes), \
                patch.object(notes, "create_note", create), \
                patch.object(notes, "check_note_list_delete_confirmation", note_list), \
                patch.object(notes, "exercise_notes", exercise), \
                patch.object(notes, "check_normal_page_menu", page_menu), \
                patch.object(notes, "js", return_value=True) as chrome_js:
            measured = notes.run(ctx)
        self.assertEqual(calls, ["open", "create", "note-list", "exercise", "page"])
        self.assertEqual(ctx.launch.call_count, 1)
        self.assertIs(ctx.prefs["floorp.panelSidebar.enabled"], True)
        self.assertIn("clearClipboard()", chrome_js.call_args.args[1])
        check_stages(KEY, tuple(measured["stages"].items()))

    def test_right_click_uses_trusted_pointer_input(self):
        client = Mock()
        client.script.side_effect = [
            True,
            dict(copy=True, cut=True, paste=True, pasteNoFormatting=True, delete=True, selectAll=True),
        ]
        state = notes.open_menu(client, [120, 240])
        self.assertEqual(state["copy"], True)
        command = client.command.call_args.args
        self.assertEqual(command[0], "WebDriver:PerformActions")
        actions = command[1]["actions"][0]["actions"]
        self.assertEqual(actions[0]["x"], 120)
        self.assertEqual(actions[1]["button"], 2)
        self.assertIn("w.gContextMenu?.browser===panel", client.script.call_args_list[0].args[0])

    def test_activation_uses_a_trusted_click_when_geometry_is_available(self):
        client = Mock()
        client.script.return_value = dict(point=[120, 240], synthetic=False)
        with patch.object(notes, "pointer") as pointer_input, \
                patch.object(notes, "wait_menu_closed") as closed:
            notes.activate_notes_item(client, "context-copy")
        pointer_input.assert_called_once_with(client, 120, 240)
        closed.assert_called_once_with(client)

    def test_activation_allows_only_the_macos_native_menu_fallback(self):
        client = Mock()
        client.script.return_value = dict(synthetic=True)
        with patch.object(notes, "pointer") as pointer_input, \
                patch.object(notes, "wait_menu_closed"):
            notes.activate_notes_item(client, "context-copy")
        pointer_input.assert_not_called()
        self.assertIn("popup.activateItem(item)", client.script.call_args.args[0])

    def test_normal_page_selection_explicitly_binds_the_selected_content(self):
        client = Mock()
        client.script.side_effect = ["selected-handle", [30, 40], [100, 200]]
        point = notes.select_normal_page_heading(client)
        self.assertEqual(point, [130, 240])
        client.switch.assert_called_once_with("selected-handle")
        self.assertEqual([call.args[0] for call in client.context.call_args_list], ["content", "chrome"])

    def test_note_list_right_click_requires_confirmation_without_native_menu(self):
        client = Mock()
        client.script.return_value = True
        with patch.object(notes, "note_row_point", return_value=[1, 2]), \
                patch.object(notes, "delete_cancel_point", return_value=[3, 4]), \
                patch.object(notes, "wait"), \
                patch.object(notes, "pointer") as pointer_input:
            self.assertIs(notes.check_note_list_delete_confirmation(client), True)
        self.assertEqual(pointer_input.call_args_list,
                         [call(client, 1, 2, 2), call(client, 3, 4)])
        self.assertIn("popup?.state !== 'open'", client.script.call_args_list[-1].args[0])

    def test_delete_cancel_uses_a_stable_testid(self):
        client = Mock()
        client.script.return_value = [3, 4]
        self.assertEqual(notes.delete_cancel_point(client), [3, 4])
        self.assertIn('[data-testid="notes-delete-cancel"]', client.script.call_args.args[0])

    def test_keyboard_selection_uses_the_platform_accelerator(self):
        for system, accelerator in (("Linux", "\ue009"), ("Darwin", "\ue03d")):
            with self.subTest(system=system), \
                    patch.object(notes.platform, "system", return_value=system), \
                    patch.object(notes, "notes_point", return_value=[1, 2]), \
                    patch.object(notes, "pointer"), \
                    patch.object(notes, "keys") as key_input, \
                    patch.object(notes, "wait"):
                notes.select_all_with_keyboard(Mock())
                self.assertEqual(key_input.call_args.args[1], [accelerator, "a"])


if __name__ == "__main__":
    unittest.main()
