// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID as membership } from "../utils/workspaces-static-names.ts";
import { withWindows } from "./workspace-last-tab-test-utils.ts";

const trial = "nora.dev.workspace_tab_session";
const owner = "workspace-empty-test@example.invalid";
const scenarios = [
  "ordinary",
  "open-owner",
  "open-member",
  "open-redirect",
  "select-member",
] as const;
const restoreScenarios = ["open-restore", "select-restore"] as const;

async function exercise(
  managed: boolean,
  scenario: typeof scenarios[number] | typeof restoreScenarios[number],
  failOpens = 0,
) {
  const prefs = Services.prefs;
  const had = prefs.prefHasUserValue(trial);
  const previous = prefs.getBoolPref(trial, false);
  try {
    prefs.setBoolPref(trial, managed);
    await withWindows(false, false, async (open) => {
      const win = await open();
      const gb = win.gBrowser;
      const api = win.workspacesFuncs;
      assert(api, "workspace API is initialized");
      const a = api.getSelectedWorkspaceID();
      const original = gb.selectedTab as XULElement;
      const alternate = gb.addTab("about:blank", {
        inBackground: true,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      }) as XULElement;
      const b = api.createNoNameWorkspace();
      api.changeWorkspace(a);
      const before = Array.from(gb.tabs);
      assert(
        a !== b && gb.selectedTab === original && before.length === 3 &&
          before.every((tab) => (tab as XULElement).hasAttribute(membership)),
        "no existing tab can be claimed for the empty workspace",
      );
      const created: XULElement[] = [];
      let notices = 0;
      let interrupted = false;
      const restore = () => {
        win.dispatchEvent(new Event("SSWindowStateBusy"));
        interrupted = true;
        win.dispatchEvent(new Event("SSWindowStateReady"));
      };
      win.addEventListener("floorp-workspace-container-ready", () => notices++);
      const onOpen = (event: Event) => {
        const tab = event.target as XULElement;
        created.push(tab);
        if (scenario === "open-restore") {
          restore();
        } else if (scenario === "select-restore") {
          tab.addEventListener("TabSelect", restore, { once: true });
        } else if (scenario === "open-owner") {
          gb.hideTab(tab, owner);
          interrupted = tab.hidden &&
            globalThis.SessionStore.getCustomTabValue(tab, "hiddenBy") ===
              owner;
        } else if (scenario === "open-member") {
          tab.setAttribute(membership, b);
          interrupted = true;
        } else if (scenario === "open-redirect") {
          gb.selectedTab = alternate;
          interrupted = gb.selectedTab === alternate;
        } else if (scenario === "select-member") {
          tab.addEventListener("TabSelect", () => {
            tab.setAttribute(membership, b);
            interrupted = true;
          }, { once: true });
        }
      };
      gb.tabContainer.addEventListener("TabOpen", onOpen);
      const descriptor = Object.getOwnPropertyDescriptor(gb, "addTab");
      const add = gb.addTab.bind(gb);
      let failures = 0;
      if (failOpens) {
        Object.defineProperty(gb, "addTab", {
          configurable: true,
          value: (...args: Parameters<GBrowser["addTab"]>) => {
            if (failures < failOpens) {
              failures++;
              throw new Error("interrupted workspace tab creation");
            }
            return add(...args);
          },
        });
      }
      try {
        const c = api.createNoNameWorkspace();
        assertEquals(
          failures,
          failOpens,
          "requested creation faults were exercised",
        );
        assert(
          c !== a && c !== b && created.length === 1 &&
            gb.tabs.length === before.length + 1 &&
            before.every((tab) => Array.from(gb.tabs).includes(tab)),
          "exactly one creation, all original tabs survive",
        );
        const added = created[0];
        const normal = scenario === "ordinary";
        if (normal && failOpens) {
          assert(
            gb.selectedTab === added && !added.hidden &&
              added.getAttribute(membership) === a &&
              api.getSelectedWorkspaceID() === a && !original.hidden &&
              !alternate.hidden &&
              !globalThis.SessionStore.getCustomTabValue(added, "hiddenBy") &&
              notices === 0,
            "a successful legacy fallback selects only a fresh default tab",
          );
          return;
        }
        assert(
          normal || interrupted,
          scenario + " actually interrupted the switch",
        );
        assertEquals(
          globalThis.SessionStore.getCustomTabValue(added, "hiddenBy"),
          scenario === "open-owner" ? owner : "",
          scenario + " preserves the new visibility owner",
        );
        assertEquals(
          added.getAttribute(membership),
          normal ? c : scenario.endsWith("-member") ? b : a,
          scenario + " preserves the current association",
        );
        const selected = normal || scenario === "select-member" ||
            scenario === "select-restore"
          ? added
          : scenario === "open-redirect"
          ? alternate
          : original;
        assert(
          gb.selectedTab === selected && !selected.hidden &&
            original.hidden === normal &&
            alternate.hidden === normal &&
            added.hidden === (scenario === "open-owner") &&
            api.getSelectedWorkspaceID() === (normal ? c : a) &&
            notices === (normal ? 1 : 0),
          scenario + " commits only the uninterrupted switch",
        );
      } finally {
        if (failOpens) {
          if (descriptor) Object.defineProperty(gb, "addTab", descriptor);
          else Reflect.deleteProperty(gb, "addTab");
        }
        gb.tabContainer.removeEventListener("TabOpen", onOpen);
      }
    });
  } finally {
    if (had) prefs.setBoolPref(trial, previous);
    else prefs.clearUserPref(trial);
  }
}

export async function runAllTests() {
  await runTests(
    "workspaceEmptySwitch.test.ts",
    [true, false].flatMap((managed) =>
      [...scenarios, ...(managed ? restoreScenarios : [])].map((scenario) => ({
        name: (managed ? "managed" : "legacy") + " " + scenario,
        fn: () => exercise(managed, scenario),
      }))
    ).concat([1, 2].flatMap((count) =>
      scenarios.map((scenario) => ({
        name: "legacy fallback " + count + " " + scenario,
        fn: () => exercise(false, scenario, count),
      }))
    )),
  );
}
