// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { logSplitViewContextState } from "../patches/context-menu.ts";
import type {
  SplitViewTab,
  SplitViewWrapper,
} from "../data/types.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function makeLogger(): { logger: ConsoleInstance; lines: string[] } {
  const lines: string[] = [];
  const logger = {
    debug: (...args: unknown[]) => lines.push(args.join(" ")),
    warn() {},
    error() {},
  } as unknown as ConsoleInstance;
  return { logger, lines };
}

function wrapper(tabCount: number): SplitViewWrapper {
  const tabs = Array.from({ length: tabCount }, (_, i) => ({
    label: `tab-${i}`,
    linkedBrowser: null,
    linkedPanel: `panel-${i}`,
    splitview: null,
    selected: false,
  })) as SplitViewTab[];
  return {
    tabs,
    addTabs() {},
    reverseTabs() {},
    unsplitTabs() {},
  };
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "stays silent for an ordinary root popup",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(logger, null, [
          { splitview: null },
        ]);
        assertEquals(hasSplitTab, false, "ordinary tab is not a split member");
        assertEquals(lines.length, 0, "ordinary root popup logs nothing");

        logSplitViewContextState(logger, null, []);
        assertEquals(
          lines.length,
          0,
          "repeated ordinary openings stay silent",
        );
      },
    },
    {
      name: "logs once when an active split wrapper is open",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(
          logger,
          wrapper(2),
          [{ splitview: null }],
        );
        assertEquals(hasSplitTab, false, "wrapper state is not a split tab");
        assertEquals(lines.length, 1, "active wrapper logs one diagnostic");
        assert(
          lines[0].includes("activeSplitView=true") &&
            lines[0].includes("activeTabs=2"),
          "diagnostic reports wrapper state and active pane count",
        );

        logSplitViewContextState(logger, wrapper(2), [{ splitview: null }]);
        assertEquals(
          lines.length,
          2,
          "each opening emits exactly one line",
        );
      },
    },
    {
      name: "logs once when the context tab belongs to a split view",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(logger, null, [
          { splitview: {} as XULElement },
        ]);
        assertEquals(hasSplitTab, true, "split-member tab is detected");
        assertEquals(lines.length, 1, "split-member tab logs one diagnostic");
        assert(
          lines[0].includes("activeSplitView=false") &&
            lines[0].includes("hasSplitViewTab=true"),
          "diagnostic reports the split-member condition",
        );
      },
    },
  ];

  await runTests("context-menu-diagnostic.test.ts", tests);
}
