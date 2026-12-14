// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { getTabCommands } from "../../command-palette/tab-provider.ts";
import {
  loadTabs,
  tabSwitcherCommand,
} from "../../command-palette/multiInputCommand/switcher/tab-switcher.ts";
import { getTabIdentity } from "../../../utils/tab-identity.ts";
import {
  WORKSPACE_TAB_ATTRIBUTION_ID as membership,
} from "../utils/workspaces-static-names.ts";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";

const trial = "nora.dev.workspace_tab_session";
const otherOwner = "workspace-palette-test@example.invalid";

async function exercise(entry: "dynamic" | "switcher", claimed: boolean) {
  const prefs = Services.prefs;
  const hadTrial = prefs.prefHasUserValue(trial);
  const previous = prefs.getBoolPref(trial, false);
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  try {
    prefs.setBoolPref(trial, true);
    await withWindows(false, false, async (open) => {
      const win = await open();
      const gb = win.gBrowser;
      const api = win.workspacesFuncs as typeof win.workspacesFuncs & {
        ownsTabVisibility(): boolean;
      };
      assert(
        !PrivateBrowsingUtils.isWindowPrivate(win) && api?.ownsTabVisibility(),
        "the managed normal window owns visibility",
      );
      const a = api.getSelectedWorkspaceID();
      const source = gb.selectedTab as XULElement;
      const b = api.createNoNameWorkspace();
      const first = gb.selectedTab as XULElement;
      const add = (url: string) =>
        gb.addTab(url, {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
          inBackground: true,
        }) as XULElement;
      const url = "about:blank#palette-" + crypto.randomUUID();
      const twin = add(url);
      const target = add(url);
      await waitFor(
        () =>
          [twin, target].every((tab) =>
            tab.linkedBrowser?.currentURI?.spec === url
          ),
        "two B members finish loading the same URL",
      );
      // B's remembered selection, the first URL match and the requested
      // tab are all distinct. Switching to B alone is insufficient.
      gb.selectedTab = first;
      api.changeWorkspace(a);
      const members = [first, twin, target];
      const inA = () =>
        api.getSelectedWorkspaceID() === a && gb.selectedTab === source &&
        !source.hidden && members.every((tab) => tab.hidden);
      await waitFor(inA, "A is current and all three members of B are hidden");
      const tabs = Array.from(gb.tabs);
      const intact = () =>
        tabs.length === 4 && gb.tabs.length === tabs.length &&
        tabs.every((tab, i) => gb.tabs[i] === tab) &&
        source.getAttribute(membership) === a &&
        members.every((tab) => tab.getAttribute(membership) === b);
      assert(a !== b && intact(), "both workspaces have their own members");

      const id = getTabIdentity(target);
      let invoke: (window: Window) => void;
      if (entry === "dynamic") {
        const commands = getTabCommands(win).filter((c) =>
          c.description === url
        );
        const command = commands.find((c) => c.id === "__tab__" + id);
        assert(
          commands.length === 2 && command,
          "distinct native tab commands",
        );
        invoke = (window) => command.fn(window);
      } else {
        const loaded = await loadTabs(win);
        const choices = (Array.isArray(loaded) ? loaded : loaded.choices)
          .filter((c) => c.description?.startsWith(url));
        const choice = choices.find((c) => c.value === id);
        assert(choices.length === 2 && choice, "distinct native tab choices");
        invoke = (window) =>
          tabSwitcherCommand.fn(window, { tab: choice.value });
      }
      const selected = globalThis.gBrowser.selectedTab;
      invoke(window);
      assert(
        globalThis.gBrowser.selectedTab === selected && inA() && intact(),
        "a command invoked from another window leaves both windows untouched",
      );

      if (claimed) {
        // Ownership changed after the palette captured this choice.
        const store = globalThis.SessionStore;
        store.setCustomTabValue(target, "hiddenBy", otherOwner);
        const changes: string[] = [];
        for (const type of ["TabShow", "TabHide", "TabSelect"]) {
          win.addEventListener(type, () => changes.push(type));
        }
        invoke(win);
        assert(
          inA() && intact() && api.ownsTabVisibility() &&
            store.getCustomTabValue(target, "hiddenBy") === otherOwner,
          "a protected target cannot be revealed, selected or replaced by another B member",
        );
        assertEquals(changes.length, 0, "no transient selection or reveal");
        return;
      }
      invoke(win);
      assert(
        gb.selectedTab === target && api.getSelectedWorkspaceID() === b &&
          source.hidden && members.every((tab) => !tab.hidden) && intact(),
        "the exact B tab wins over its twin and B's remembered selection",
      );
      const next = add("about:blank");
      assert(
        next.getAttribute(membership) === b && !next.hidden &&
          api.getSelectedWorkspaceID() === b && gb.selectedTab === target,
        "the next background tab belongs to B",
      );
      prefs.setBoolPref(trial, false);
      assert(
        !api.ownsTabVisibility() && !source.hidden,
        "retiring the managed session releases A",
      );
    });
  } finally {
    if (hadTrial) prefs.setBoolPref(trial, previous);
    else prefs.clearUserPref(trial);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests(
    "workspacePaletteSelection.test.ts",
    (["dynamic", "switcher"] as const).flatMap((entry) => [
      {
        name: `${entry} switches to the specified hidden workspace tab`,
        fn: () => exercise(entry, false),
      },
      {
        name: `${entry} respects another owner's intervening hiddenBy`,
        fn: () => exercise(entry, true),
      },
    ]),
  );
}
