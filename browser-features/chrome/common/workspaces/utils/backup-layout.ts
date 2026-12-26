// SPDX-License-Identifier: MPL-2.0
import { type BackupLayout, WORKSPACE_BACKUP_LIMITS } from "./backup-types.ts";

type Container<T> = { tabs: T[]; label?: string };
type Native<T> = {
  group?: Container<T>;
  splitview?: Container<T>;
  pinned?: boolean;
};

function validLabel(label: unknown): label is string {
  return typeof label === "string" &&
    label.length <= WORKSPACE_BACKUP_LIMITS.maxNameLength &&
    !/[\r\n\0]/.test(label);
}

export function validLayout(
  value: unknown,
  tabs: { pinned: boolean }[],
): boolean {
  if (!Array.isArray(value) || value.length > tabs.length) return false;
  let next = 0;
  for (const item of value) {
    if (
      !item || !Number.isSafeInteger(item.start) || item.start < next ||
      !Number.isSafeInteger(item.count) || item.count < 1 ||
      item.start + item.count > tabs.length ||
      !(item.kind === "group" && validLabel(item.label) ||
        item.kind === "split" && item.count === 2)
    ) return false;
    next = item.start + item.count;
    if (tabs.slice(item.start, next).some((tab) => tab.pinned)) return false;
  }
  return true;
}

// Capture only whole, disjoint containers after privacy and budget filtering.
// A group with an excluded member must not even contribute its label.
export function captureLayout<T extends object>(tabs: T[]): BackupLayout[] {
  const layout: BackupLayout[] = [];
  const seen = new Set<Container<T>>();
  for (const [start, tab] of tabs.entries()) {
    const { group, splitview } = tab as Native<T>;
    const container = group ?? splitview;
    if (!container || seen.has(container)) continue;
    seen.add(container);
    const members = Array.from(container.tabs ?? []);
    if (
      !members?.length || !members.every((member, i) => {
        const native = member as Native<T>;
        return tabs[start + i] === member && !native.pinned &&
          (group
            ? native.group === group && !native.splitview
            : native.splitview === splitview && !native.group);
      })
    ) continue;
    if (group && validLabel(group.label)) {
      layout.push({
        kind: "group",
        start,
        count: members.length,
        label: group.label,
      });
    } else if (!group && members.length === 2) {
      layout.push({ kind: "split", start, count: 2 });
    }
  }
  return layout;
}

type Outcome<T> = { readonly ok: boolean; readonly tab?: T };
type Browser<T> = {
  selectedTab: T | null;
  addTabGroup?(
    tabs: T[],
    options: { label: string; insertBefore: T },
  ): Container<T>;
  addTabSplitView?(
    tabs: T[],
    options: { insertBefore: T },
  ): Container<T> | null;
};

// Never use gBrowser.tabs indices: unrelated tabs may still be open, and a
// skipped URL has an outcome slot but no corresponding native tab.
export function restoreLayout<T extends object>(
  browser: Browser<T>,
  layout: BackupLayout[] | undefined,
  outcomes: readonly Outcome<T>[],
  offset = 0,
): number {
  if (!layout?.length) return 0;
  let failures = 0;
  const selected = browser.selectedTab;
  for (const item of layout) {
    const start = offset + item.start;
    const rows = outcomes.slice(start, start + item.count);
    if (rows.length !== item.count || rows.some((row) => !row.ok || !row.tab)) {
      continue;
    }
    const tabs = rows.map((row) => row.tab!);
    try {
      const container = item.kind === "group"
        ? browser.addTabGroup?.(tabs, {
          label: item.label,
          insertBefore: tabs[0],
        })
        : browser.addTabSplitView?.(tabs, { insertBefore: tabs[0] });
      const members = container?.tabs;
      if (
        !container || members?.length !== tabs.length ||
        !tabs.every((tab, i) => {
          const native = tab as Native<T>;
          return members[i] === tab &&
            (item.kind === "group"
              ? native.group === container && !native.splitview
              : native.splitview === container && !native.group);
        }) ||
        (item.kind === "group" && container.label !== item.label)
      ) {
        throw new Error("layout-mismatch");
      }
    } catch {
      // The browser can attach some members before throwing. These tabs
      // are live and must still count for placeholder cleanup.
      failures++;
    }
  }
  try {
    if (selected && browser.selectedTab !== selected) {
      browser.selectedTab = selected;
    }
  } catch {
    failures++;
  }
  return failures;
}
