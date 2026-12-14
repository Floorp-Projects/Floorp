// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { WorkspacesSyncController } from "../workspacesSync.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID } from "../utils/workspaces-static-names.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const pending = "https://example.invalid/sync-pending";
const failure = () =>
  new Error(`${pending}?form=synthetic-input synthetic-title synthetic-body`);

function addTab(): XULElement {
  return gBrowser.addTab("about:blank", {
    inBackground: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}

async function checkDiagnostics(
  throwing: boolean,
  messages: string[],
  exercise: () => void | Promise<void>,
) {
  const calls: unknown[][] = [];
  const original = console.error;
  try {
    console.error = (...args: unknown[]) => {
      calls.push(args);
      if (throwing) throw new Error("diagnostic sink unavailable");
    };
    await exercise();
  } finally {
    console.error = original;
  }
  assertEquals(calls.length, messages.length, "one diagnostic per failure");
  for (const [index, args] of calls.entries()) {
    assert(
      args.length === 1 && args[0] === "[WorkspacesSync] " + messages[index],
      "only the fixed failure category may reach the console",
    );
  }
}

async function testPendingTab(throwing: boolean) {
  const tab = addTab();
  let reads = 0;
  try {
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        incomingNavigations: new Map(),
        sessionStore: {
          getCustomTabValue: (candidate: XULElement, key: string) =>
            candidate === tab && key === "floorp-workspace-sync-url"
              ? pending
              : "",
          getTabState() {
            reads++;
            throw failure();
          },
        },
      },
    ) as { syncableURL(tab: XULElement): string | undefined };
    await checkDiagnostics(throwing, ["Could not read pending tab"], () => {
      assert(
        controller.syncableURL(tab) === pending,
        "a failed state read still uses the pending public URL",
      );
    });
    assertEquals(reads, 1, "the fallback followed a failed state read");
  } finally {
    gBrowser.removeTab(tab, { animate: false });
  }
}

async function testReopenRecovery(throwing: boolean) {
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const transaction = () => ({
    token: uuid(),
    workspaceId: uuid(),
    tabId: uuid(),
  });
  const committed = transaction();
  const interrupted = transaction();
  const id = "floorp-workspace-sync-id";
  const owner = "floorp-workspace-sync-owner";
  const targetKey = "floorp-workspace-sync-reopen-target";
  const sourceKey = "floorp-workspace-sync-reopen-source";
  const selected = gBrowser.selectedTab;
  const added: XULElement[] = [];
  try {
    const target = addTab();
    added.push(target);
    const source = addTab();
    added.push(source);
    target.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, committed.workspaceId);
    source.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, interrupted.workspaceId);
    // Keep synthetic reopen markers local to this controller. Native tabs
    // from other tests must not participate in either transaction.
    const values = new Map([
      [
        target,
        new Map([
          [targetKey, JSON.stringify(committed)],
          [id, committed.tabId],
          [owner, committed.workspaceId],
        ]),
      ],
      [source, new Map([[sourceKey, JSON.stringify(interrupted)]])],
    ]);
    const finished: string[] = [];
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        sessionStore: {
          getCustomTabValue: (tab: XULElement, key: string) =>
            values.get(tab)?.get(key) ?? "",
          setCustomTabValue: (tab: XULElement, key: string, value: string) =>
            values.get(tab)?.set(key, value),
        },
        api: {
          isRetired: () => false,
          finishContainerReopen(token: string, success: boolean) {
            finished.push(`${token}/${success}`);
            return Promise.reject(failure());
          },
        },
      },
    ) as { recoverContainerReopens(current: () => boolean): Promise<void> };
    await checkDiagnostics(throwing, [
      "Could not finish restored container operation",
      "Could not restore container source tab",
    ], () => controller.recoverContainerReopens(() => !window.closed));
    assert(
      finished.join() === `${committed.token}/true,${interrupted.token}/false`,
      "both transactions reached the provider despite the first rejection",
    );
    assert(
      values.get(target)?.get(targetKey) === "" &&
        values.get(target)?.get(id) === committed.tabId &&
        values.get(target)?.get(owner) === committed.workspaceId &&
        values.get(source)?.get(sourceKey) === "" &&
        values.get(source)?.get(id) === interrupted.tabId &&
        values.get(source)?.get(owner) === interrupted.workspaceId,
      "both identities survive and both reopen markers are consumed",
    );
    assert(
      gBrowser.selectedTab === selected &&
        added.every((tab) => gBrowser.tabs.includes(tab)),
      "recovery preserves the original selection and both physical tabs",
    );
  } finally {
    for (const tab of added) {
      if (gBrowser.tabs.includes(tab)) {
        gBrowser.removeTab(tab, { animate: false });
      }
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceSyncDiagnostics.test.ts", [
    {
      name: "UV-20 pending tab diagnostics omit state read exceptions",
      fn: () => testPendingTab(false),
    },
    {
      name: "pending tab fallback survives a throwing console",
      fn: () => testPendingTab(true),
    },
    {
      name: "UV-20 reopen diagnostics omit provider rejections",
      fn: () => testReopenRecovery(false),
    },
    {
      name: "reopen recovery continues when the console throws",
      fn: () => testReopenRecovery(true),
    },
  ]);
}
