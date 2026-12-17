// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { captureLayout, restoreLayout } from "../utils/backup-layout.ts";
import { isWorkspaceBackupWindow } from "../utils/workspaces-backup-helpers.ts";

type Tab = {
  name: string;
  group?: { label: string; tabs: Tab[] };
  splitview?: { tabs: Tab[] };
};

const makeTabs = (): Tab[] =>
  ["One", "Two", "Left", "Right"].map((name) => ({ name }));
function fixture() {
  const tabs = makeTabs();
  const group = { tabs: tabs.slice(0, 2), label: "QA Pair" };
  const splitview = { tabs: tabs.slice(2) };
  for (const t of group.tabs) t.group = group;
  for (const t of splitview.tabs) t.splitview = splitview;
  return tabs;
}

export async function runAllTests() {
  await runTests("backup layout", [
    {
      name:
        "H-22/H-23 retain exact membership and selection in an additive restore",
      fn() {
        const layout = captureLayout(fixture());
        assertEquals(
          JSON.stringify(layout),
          JSON.stringify([
            { kind: "group", start: 0, count: 2, label: "QA Pair" },
            { kind: "split", start: 2, count: 2 },
          ]),
          "saved group and split",
        );
        const settings: Tab = { name: "Settings" };
        const browser = {
          selectedTab: settings,
          addTabGroup(tabs: Tab[], { label }: { label: string }) {
            const group = { tabs, label };
            for (const tab of tabs) tab.group = group;
            return group;
          },
          addTabSplitView(tabs: Tab[]) {
            this.selectedTab = tabs[0];
            const splitview = { tabs };
            for (const tab of tabs) tab.splitview = splitview;
            return splitview;
          },
        };
        const fresh = makeTabs();
        const rows = [{ name: "Another window" }, ...fresh].map((tab) => ({
          ok: true,
          tab,
        }));
        restoreLayout(browser, layout, rows, 1);
        assert(rows.every((r) => r.ok), "all fresh tabs placed");
        assertEquals(browser.selectedTab, settings, "preserve focus");
        const [one, two, left, right] = fresh;
        assert(
          one.group && one.group === two.group && one.group.label === "QA Pair",
          "new group",
        );
        assert(
          one.group.tabs[0] === one && one.group.tabs[1] === two,
          "group order",
        );
        assert(
          left.splitview && left.splitview === right.splitview,
          "new split",
        );
        assert(
          left.splitview.tabs[0] === left && left.splitview.tabs[1] === right,
          "pane order",
        );
        assert(
          !left.group && !right.group && !one.splitview && !two.splitview,
          "disjoint",
        );
      },
    },
    {
      name: "Excluded members cannot disclose a group name or shift a pane",
      fn() {
        const [one, , left] = fixture();
        assertEquals(
          captureLayout([one, left]).length,
          0,
          "no partial containers",
        );
        const rows = makeTabs().map((tab) => ({ ok: true, tab }));
        rows[0].ok = false;
        restoreLayout(
          { selectedTab: null, addTabSplitView: () => null },
          captureLayout(fixture()),
          rows,
        );
        assert(
          rows[1].ok && !rows[2].ok && !rows[3].ok,
          "skip incomplete group, flag missing split",
        );
        const other = makeTabs().map((tab) => ({ ok: true, tab }));
        restoreLayout(
          {
            selectedTab: null,
            addTabSplitView: (tabs) => ({ tabs: [...tabs].reverse() }),
          },
          captureLayout(fixture()),
          other,
        );
        assert(
          other.every((row) => !row.ok),
          "reject missing group API and reversed panes",
        );
      },
    },
    {
      name: "Read old v2 records, reject malformed or overlapping ranges",
      fn() {
        const tabs = makeTabs().map((t) => ({
          state: null,
          title: t.name,
          url: null,
          isSelected: false,
          pinned: false,
          userContextId: 0,
          lastShownWorkspaceId: null,
        }));
        const snapshot = { isFocused: true, tabs };
        assert(isWorkspaceBackupWindow(snapshot), "legacy window");
        const layout = captureLayout(fixture());
        assert(isWorkspaceBackupWindow({ ...snapshot, layout }), "round trip");
        for (
          const invalid of [
            [layout[0], layout[0]],
            [{ ...layout[1], start: 3 }],
            [{ ...layout[0], label: "x".repeat(257) }],
            [{ ...layout[1], count: 1 }],
            [{ ...layout[0], start: -1 }],
            [{ ...layout[0], start: 0.5 }],
            [null],
          ]
        ) {
          assert(
            !isWorkspaceBackupWindow({ ...snapshot, layout: invalid }),
            "invalid layout",
          );
        }
        tabs[1].pinned = true;
        assert(
          !isWorkspaceBackupWindow({ ...snapshot, layout }),
          "pinned tab in group",
        );
      },
    },
  ]);
}
