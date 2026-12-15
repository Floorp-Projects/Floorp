// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "./FeatureRecovery.sys.mts";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
  localBuildIdentity,
} from "./feature-host/FeatureHostBuild.ts";
import { TabVisibilityLease } from "./feature-host/TabVisibilityLease.ts";
import { watchTabRestore } from "./feature-host/TabRestore.ts";
import { workspaceSplit } from "./feature-host/WorkspaceSplit.ts";
import en from "../../../i18n/en-US/browser-chrome.json" with { type: "json" };
import ja from "../../../i18n/ja-JP/browser-chrome.json" with { type: "json" };

const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);

const MENU_ID = "floorp-feature-recovery";

interface RecoveryWindow extends Window {
  gBrowser?: {
    readonly tabs: readonly XULElement[];
    readonly selectedTab?: XULElement;
    floorpShowSplitPane?(
      tab: XULElement,
      wrapper: XULElement,
      canApply?: () => boolean,
    ): void;
    floorpRevealSplitWrapper?(
      wrapper: XULElement,
      canApply?: () => boolean,
    ): void;
    showTab(
      tab: XULElement,
      options?: { floorpSingleTab: true; floorpCanApply?: () => boolean },
    ): void;
  };
  SessionStore?: { getCustomTabValue(tab: XULElement, key: string): string };
  floorpWebPanelWindow?: boolean;
  workspacesFuncs?: { ownsTabVisibility?(tab: XULElement): boolean };
  FirefoxViewHandler?: { tab?: XULElement };
}

function normalWindow(win: RecoveryWindow) {
  return !win.closed && win.toolbar?.visible &&
    win.document.documentElement.getAttribute("windowtype") ===
      "navigator:browser" &&
    !win.floorpWebPanelWindow &&
    !new URL(win.location.href).searchParams.has("floorpWebPanelId") &&
    !PrivateBrowsingUtils.isWindowPrivate(win);
}

// A restore can replace the record under the same tab element. Compare
// reader-local tokens only when Core already runs its optional trial.
// The recovery menu must still work without that module or its startup.
function recoveryIdentity(tab: XULElement) {
  try {
    const path =
      "resource://noraneko/modules/feature-host/TabSessionIdentity.sys.mjs";
    if (!Components.utils.isESModuleLoaded(path)) return;
    const lookup = (ChromeUtils.importESModule(
      path,
    ) as typeof import("./feature-host/TabSessionIdentity.sys.mts"))
      .createTabIdentityReader();
    if (!lookup) return;
    const expected = lookup(tab);
    // A replaced record may still be awaiting Core's next assignment.
    // Do not equate two unrelated records that both lack a reader token.
    if (expected === null) {
      const matches = lookup.captureRecovery(tab);
      if (matches) return matches;
      // With no readable record the ordinary Core checks still apply.
      // If the trial ends or the record becomes readable, the user must
      // observe the current tab again before revealing it.
      return (current: XULElement) =>
        lookup.active() && !lookup.captureRecovery(current) && lookup.active();
    }
    return (current: XULElement, unclaimed = false) =>
      lookup(current, unclaimed) === expected;
  } catch {
    // An unavailable optional module cannot disable Core recovery.
    return;
  }
}

// Legacy Workspaces hides ordinary tabs without a hiddenBy owner. Only
// recover one in this window on a user command. Never override an extension,
// reveal a split sibling or change the selected tab or workspace membership.
function recoverableTab(
  win: RecoveryWindow,
  matches?: (tab: XULElement, unclaimed?: boolean) => boolean,
) {
  try {
    const { document: doc, SessionStore: store, gBrowser: browser } = win;
    if (!normalWindow(win) || !store || !browser) return;
    const controller = win.workspacesFuncs;
    const current = (tab: XULElement, index: number) => {
      const state = tab as XULElement & {
        closing?: boolean;
        group?: unknown;
        splitview?: unknown;
      };
      return tab.hidden && tab.isConnected && tab.ownerDocument === doc &&
        tab.getAttribute("floorpWorkspaceId") && !state.closing &&
        !state.group && !state.splitview &&
        !tab.hasAttribute("floorp-disablehistory") &&
        tab !== win.FirefoxViewHandler?.tab &&
        win.workspacesFuncs === controller && win.document === doc &&
        win.SessionStore === store && win.gBrowser === browser &&
        browser.tabs[index] === tab && normalWindow(win) &&
        !TabVisibilityLease.protects(doc, tab);
    };
    // Check the same tab and window on both sides of each ownership read.
    // Neither a replacement controller nor an adopted tab inherits a result.
    const unclaimed = (tab: XULElement, index: number) =>
      current(tab, index) && store.getCustomTabValue(tab, "hiddenBy") === "" &&
      current(tab, index);
    // Reentrant code may add tabs. Only consider the original range.
    const tabs = browser.tabs;
    const count = tabs.length;
    for (let index = 0; index < count; index++) {
      try {
        const tab = tabs[index];
        if (!tab || !unclaimed(tab, index)) continue;
        // A legacy controller without an ownership signal retains its claim.
        if (
          !controller ||
          (controller.ownsTabVisibility?.(tab) === false &&
            unclaimed(tab, index))
        ) {
          // Both a controller and an identity lookup can re-enter the store.
          return !matches || (matches(tab) && unclaimed(tab, index) &&
              matches(tab, true) && current(tab, index))
            ? tab
            : undefined;
        }
      } catch {
        // Unknown ownership protects this tab. Other tabs can still
        // independently qualify for recovery in the same window.
        continue;
      }
    }
  } catch {
    // A missing SessionStore must not block the other recovery controls.
  }
}

// The ordinary command never reveals siblings. This separate command
// restores one existing split without switching workspaces or selecting it.
function splitRecovery(win: RecoveryWindow) {
  const browser = win.gBrowser;
  if (!browser?.floorpShowSplitPane || !browser.selectedTab) return;
  const doc = win.document;
  const allowed = (panes: XULElement[]) => {
    const controller = win.workspacesFuncs;
    return (!controller ||
      panes.every((tab) => controller.ownsTabVisibility?.(tab) === false)) &&
      win.workspacesFuncs === controller && normalWindow(win) &&
      win.document === doc && win.gBrowser === browser &&
      panes.every((tab) => !TabVisibilityLease.protects(doc, tab));
  };
  for (const [index, tab] of browser.tabs.entries()) {
    try {
      const split = (tab as XULElement & { splitview?: XULElement }).splitview;
      if (!split?.hidden) continue;
      const target = workspaceSplit(win, tab, index);
      if (
        !target || !target.wrapper.hidden ||
        !allowed(target.panes) || !target.current()
      ) continue;
      const panes = target.panes.map((pane) => new WeakRef(pane));
      const identities = target.panes.map(recoveryIdentity);
      const wrapper = new WeakRef(target.wrapper);
      const { membership } = target;
      const selected = new WeakRef(browser.selectedTab);
      const sameSelection = recoveryIdentity(browser.selectedTab);
      return (current: () => boolean) => {
        try {
          const left = panes[0].deref();
          if (!left || !current() || browser.selectedTab !== selected.deref()) {
            return;
          }
          const pair = workspaceSplit(win, left);
          if (
            pair && pair.wrapper === wrapper.deref() && pair.wrapper.hidden &&
            pair.membership === membership &&
            pair.panes.every((pane, i) => pane === panes[i].deref())
          ) {
            pair.reveal(() =>
              allowed(pair.panes) && current() &&
              !!browser.selectedTab &&
              browser.selectedTab === selected.deref() &&
              (!sameSelection || sameSelection(browser.selectedTab)) &&
              pair.panes.every((pane, i) =>
                identities[i]?.(pane, true) ?? true
              ) &&
              current()
            );
          }
        } catch {
          // A failed ownership read leaves the remaining panes untouched.
        }
      };
    } catch {
      // One unreadable split does not invalidate another recovery target.
    }
  }
}

function showLocalDetails(
  table: Element,
  durations: Element,
  activation: Element,
  refusals: Element,
  failures: Element,
  scopes: Element,
  labels: typeof en.featureRecovery.details,
) {
  const details = featureRecovery.localDetails();
  const timings: string[] = [];
  const activations: string[] = [];
  const refused: string[] = [];
  for (const row of details) {
    const { id, durationMs } = row;
    if ("activationMs" in row && row.activationMs) {
      activations.push([
        id,
        labels.runtimeStart + " " + row.activationMs.start,
        labels.initialWindows + " " + row.activationMs.windows,
      ].join(" · "));
    }
    if ("brokerRefusals" in row && row.brokerRefusals) {
      refused.push([
        id,
        labels.rateLimited + " " + row.brokerRefusals.rateLimited,
        labels.quotaExceeded + " " + row.brokerRefusals.quotaExceeded,
      ].join(" · "));
    }
    if (!durationMs) continue;
    const values = [];
    for (
      const op of [
        "opening",
        "enable",
        "update",
        "rollback",
        "disable",
        "shutdown",
      ] as const
    ) {
      const elapsed = durationMs[op];
      if (elapsed !== undefined) values.push(labels[op] + " " + elapsed);
    }
    timings.push([id, ...values].join(" · "));
  }
  if (timings.length) {
    durations.textContent = [labels.durations, ...timings].join("\n");
  }
  if (activations.length) {
    activation.textContent = [labels.activation, ...activations].join("\n");
  }
  if (refused.length) {
    refusals.textContent = [labels.refusals, ...refused].join("\n");
  }
  const rows = details.filter((row) => "resources" in row);
  if (!rows.length) return;
  const counts = rows.flatMap(({ id, childScopes, pendingTasks }) => {
    if (childScopes === undefined || pendingTasks === undefined) return [];
    return [[
      id,
      labels.childScopes + " " + (childScopes ?? "—"),
      labels.pendingTasks + " " + (pendingTasks ?? "—"),
    ].join(" · ")];
  });
  if (counts.length) {
    scopes.textContent = [labels.scopes, ...counts].join("\n");
  }
  const causes = rows.flatMap(
    ({ id, activationFailure, activationDeadlineStep }) => {
      if (!activationFailure) return [];
      const parts = [id, labels.failures[activationFailure]];
      if (activationDeadlineStep) {
        parts.push(labels.failures[activationDeadlineStep]);
      }
      return [parts.join(" · ")];
    },
  );
  if (causes.length) {
    failures.textContent = [labels.failures.heading, ...causes].join("\n");
  }
  const create = (tag: string) =>
    table.ownerDocument.createElementNS(table.namespaceURI, tag);
  function line(
    section: Element,
    tag: "th" | "td",
    values: (string | number | null)[],
  ) {
    const tr = create("tr");
    for (const value of values) {
      const cell = create(tag);
      if (tag === "th") cell.setAttribute("scope", "col");
      cell.textContent = String(value ?? "—");
      tr.append(cell);
    }
    section.append(tr);
  }
  const caption = create("caption");
  caption.textContent = labels.caption;
  const header = create("thead");
  line(header, "th", [
    labels.feature,
    labels.health,
    labels.operation,
    labels.attempts,
    labels.preflightRejections,
    labels.resources,
  ]);
  const body = create("tbody");
  for (const row of rows) {
    line(body, "td", [
      row.id,
      row.selectedHealth && labels[row.selectedHealth],
      row.operation && labels[row.operation],
      row.attempts,
      row.preflightRejections,
      row.resources,
    ]);
  }
  table.append(caption, header, body);
}

function previewDiagnostics(
  win: RecoveryWindow,
  strings: typeof en.featureRecovery,
) {
  const doc = win.document;
  if (!normalWindow(win) || doc.getElementById(MENU_ID + "-preview")) return;

  // Keep the snapshot in this chrome dialog only. Copy exactly the reviewed
  // text, even if a host changes state while the preview is open.
  let snapshot = JSON.stringify(featureRecovery.diagnostics(), null, 2);
  const html = "http://www.w3.org/1999/xhtml";
  const dialog = doc.createElementNS(html, "dialog") as HTMLDialogElement;
  dialog.id = MENU_ID + "-preview";
  dialog.style.cssText =
    "max-width: min(42rem, 85vw); border: 1px solid GrayText; border-radius: 8px; padding: 1.5rem";
  const title = doc.createElementNS(html, "h2");
  title.id = MENU_ID + "-preview-title";
  title.textContent = strings.previewTitle;
  dialog.setAttribute("aria-labelledby", title.id);
  const hint = doc.createElementNS(html, "p");
  hint.textContent = strings.previewHint;
  const report = doc.createElementNS(html, "pre");
  report.id = MENU_ID + "-report";
  report.tabIndex = 0;
  report.style.cssText =
    "max-height: 45vh; overflow: auto; user-select: text; white-space: pre-wrap; overflow-wrap: anywhere";
  report.textContent = snapshot;
  const history = doc.createElementNS(html, "details") as HTMLDetailsElement;
  history.id = MENU_ID + "-history";
  const summary = doc.createElementNS(html, "summary");
  summary.textContent = strings.localHistory;
  const identity = doc.createElementNS(html, "div");
  identity.id = MENU_ID + "-history-build";
  identity.style.cssText = "white-space: pre-line; overflow-wrap: anywhere";
  const executions = doc.createElementNS(html, "div");
  executions.id = MENU_ID + "-history-executions";
  executions.style.cssText = "white-space: pre-line; overflow-wrap: anywhere";
  const details = doc.createElementNS(html, "table");
  details.id = MENU_ID + "-history-details";
  details.style.cssText =
    "width: 100%; border-spacing: .5em; text-align: center; overflow-wrap: anywhere";
  const durations = doc.createElementNS(html, "div");
  durations.id = MENU_ID + "-history-durations";
  durations.style.whiteSpace = "pre-line";
  const activation = doc.createElementNS(html, "div");
  activation.id = MENU_ID + "-history-activation";
  activation.style.whiteSpace = "pre-line";
  const preparation = doc.createElementNS(html, "div");
  preparation.id = MENU_ID + "-history-preparation";
  preparation.style.whiteSpace = "pre-line";
  const refusals = doc.createElementNS(html, "div");
  refusals.id = MENU_ID + "-history-refusals";
  refusals.style.whiteSpace = "pre-line";
  const failures = doc.createElementNS(html, "div");
  failures.id = MENU_ID + "-history-failures";
  failures.style.whiteSpace = "pre-line";
  const scopes = doc.createElementNS(html, "div");
  scopes.id = MENU_ID + "-history-scopes";
  scopes.style.whiteSpace = "pre-line";
  const list = doc.createElementNS(html, "pre");
  list.id = MENU_ID + "-history-list";
  list.tabIndex = 0;
  list.style.cssText =
    "max-height: 20vh; overflow: auto; white-space: pre-wrap";
  history.append(
    summary,
    identity,
    executions,
    details,
    failures,
    scopes,
    durations,
    activation,
    preparation,
    refusals,
    list,
  );
  function clearHistory() {
    identity.textContent = "";
    executions.textContent = "";
    list.textContent = "";
    details.replaceChildren();
    durations.textContent = "";
    activation.textContent = "";
    preparation.textContent = "";
    refusals.textContent = "";
    failures.textContent = "";
    scopes.textContent = "";
  }
  function invalidated(records: MutationRecord[]) {
    return records.some((record) =>
      record.type === "attributes" ||
      Array.from(record.removedNodes).includes(dialog)
    );
  }
  const ownsPreview = () => {
    // DOM changes are synchronous but mutation and close events are queued.
    if (invalidated(observer.takeRecords())) discard();
    return !!snapshot && win.document === doc && normalWindow(win) &&
      dialog.isConnected &&
      dialog.ownerDocument === doc && dialog.parentNode === doc.documentElement;
  };
  history.addEventListener("toggle", () => {
    clearHistory();
    if (
      !history.open || !dialog.open || !ownsPreview() ||
      history.parentNode !== dialog ||
      ![
        summary,
        identity,
        executions,
        details,
        failures,
        scopes,
        durations,
        activation,
        preparation,
        refusals,
        list,
      ].every((node) => node.parentNode === history)
    ) return;
    list.textContent = JSON.stringify(featureRecovery.localHistory(), null, 2);
    const build = localBuildIdentity(
      import.meta.env.__VERSION2__,
      import.meta.env.__BUILDID2__,
    );
    identity.textContent = [
      "Floorp " + (build.version ?? "—") + " · Core " + (build.core ?? "—"),
      "FeatureHost " + HOST_BUILD_ID + " · " + strings.details.hostSchema +
      " " + HOST_SCHEMA,
    ].join("\n");
    const running = featureRecovery.localExecutions();
    if (running.length) {
      executions.textContent = [
        strings.details.executions,
        ...running.map(({ id, version, epoch, generation, digest }) =>
          [
            id,
            version,
            "epoch " + epoch,
            "generation " + generation,
            "SHA-256 " + digest,
          ].join(" · ")
        ),
      ].join("\n");
    }
    const labels = strings.details.preparation;
    const rows = featureRecovery.localPreparations(true).map(
      ({ id, operation, result, elapsedMs, phaseMs }) =>
        [
          id,
          labels[operation],
          labels[result],
          elapsedMs ?? "—",
          ...(["fetch", "verify", "cache"] as const).flatMap((key) =>
            phaseMs?.[key] === undefined
              ? []
              : [labels[key] + " " + phaseMs[key]]
          ),
        ].join(" · "),
    );
    if (rows.length) {
      preparation.textContent = [labels.heading, ...rows].join("\n");
    }
    showLocalDetails(
      details,
      durations,
      activation,
      refusals,
      failures,
      scopes,
      strings.details,
    );
  });
  const copy = doc.createElementNS(html, "button");
  copy.id = MENU_ID + "-copy";
  copy.textContent = strings.copy;
  const close = doc.createElementNS(html, "button");
  close.id = MENU_ID + "-close";
  close.textContent = strings.close;
  close.style.marginInlineStart = "1em";
  const result = doc.createElementNS(html, "p");
  result.setAttribute("role", "status");
  copy.addEventListener("click", () => {
    if (
      !dialog.open || !ownsPreview() || report.parentNode !== dialog ||
      copy.parentNode !== dialog || !snapshot || report.textContent !== snapshot
    ) return;
    try {
      Cc["@mozilla.org/widget/clipboardhelper;1"]
        .getService(Ci.nsIClipboardHelper).copyString(snapshot);
      result.textContent = strings.copied;
    } catch {
      result.textContent = strings.copyError;
    }
  });
  close.addEventListener("click", () => dialog.close());
  // Adoption does not fire close. Invalidate the snapshot even when a
  // removed dialog has been reinserted before mutation delivery.
  const observer = new win.MutationObserver((records: MutationRecord[]) => {
    if (invalidated(records)) discard();
  });
  function discard() {
    observer.disconnect();
    snapshot = "";
    report.textContent = "";
    clearHistory();
    dialog.remove();
    win.removeEventListener("unload", discard);
  }
  dialog.addEventListener("close", discard, { once: true });
  win.addEventListener("unload", discard, { once: true });
  try {
    dialog.append(title, hint, report, history, copy, close, result);
    observer.observe(doc.documentElement, { childList: true });
    doc.documentElement.appendChild(dialog);
    dialog.showModal();
    observer.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  } catch {
    discard();
    console.error("[FeatureHost] Diagnostic preview unavailable");
  }
}

// Compare only effects already published in this normal window. Holding the
// lease reserves the slot. No test toggles install packages or persist intent.
function policyComparison(
  win: RecoveryWindow,
  popup: Element,
  strings: typeof en.featureRecovery,
  activeRender: () => number | undefined,
) {
  const doc = win.document;
  let subjects: ReturnType<typeof featureRecovery.windowPolicies> = [];
  const observations: string[] = [];
  let interrupted = false;
  let notifying = false;
  let endRequested = false;
  const current = () => {
    if (win.document !== doc || !normalWindow(win)) return false;
    if (!subjects.length) return true;
    // Another policy may finish attaching to this window without retiring
    // any participant. Its effect would be missing from the recorded set.
    // Keep the original leases and versions even if a label is now unreadable.
    const available = featureRecovery.windowPolicies(win);
    return available.every(({ id }) =>
      subjects.some((item) => item.id === id)
    ) &&
      subjects.every(({ lease }) => lease.current());
  };

  function interruptedByRetirement() {
    const previous = subjects;
    // A policy can retire in a synchronous publication callback. Restore
    // survivors after notification and only for this exact comparison.
    void Promise.resolve().then(() => {
      if (subjects !== previous) return;
      interrupted = true;
      end();
    });
  }

  function end() {
    // A listener can synchronously end the comparison or reopen the menu
    // after another participant retires. The notifying lease cannot yet
    // restore its own effect. Keep this comparison until include returns.
    if (notifying) {
      if (subjects.length) endRequested = true;
      return;
    }
    const previous = subjects;
    subjects = [];
    observations.length = 0;
    notifying = true;
    for (const { lease } of previous) {
      try {
        lease.signal.removeEventListener("abort", interruptedByRetirement);
        if (lease.current()) lease.include(true);
      } catch {
        interrupted = true;
      }
    }
    notifying = false;
  }
  function row(id: string, label: string, action?: () => void) {
    const item = doc.createXULElement("menuitem");
    item.id = MENU_ID + "-trial-" + id;
    item.setAttribute("label", label);
    if (action) {
      const comparison = subjects;
      const generation = activeRender();
      item.addEventListener("command", () => {
        if (
          (notifying && action !== end) || subjects !== comparison ||
          generation === undefined || activeRender() !== generation ||
          !item.isConnected ||
          item.parentNode !== popup || win.document !== doc
        ) return;
        try {
          if (!current()) throw new Error("policies changed");
          action();
        } catch {
          interrupted = true;
          end();
        }
      });
    } else item.setAttribute("disabled", "true");
    popup.appendChild(item);
    return item;
  }

  function render() {
    try {
      if (subjects.length && !current()) {
        interrupted = true;
        end();
      }
      if (interrupted) row("interrupted", strings.changed);
      if (notifying) return;
      if (!subjects.length) {
        if (featureRecovery.windowPolicies(win).length < 2) return;
        row("start", strings.compare, () => {
          const available = featureRecovery.windowPolicies(win);
          if (available.length < 2) throw new Error("policies changed");
          interrupted = false;
          subjects = available;
          for (const { lease } of subjects) {
            lease.signal.addEventListener("abort", interruptedByRetirement, {
              once: true,
            });
          }
          if (!current()) throw new Error("policies changed");
        });
        return;
      }
      popup.appendChild(doc.createXULElement("menuseparator"));
      row("hint", strings.scope);
      row("interaction", strings.interaction);
      row("limits", strings.limits);
      for (const subject of subjects) {
        const item = row(
          subject.id,
          subject.id + " " + subject.version,
          () => {
            notifying = true;
            try {
              subject.lease.include(!subject.included);
              subject.included = !subject.included;
            } finally {
              notifying = false;
              if (endRequested) {
                endRequested = false;
                end();
              }
            }
          },
        );
        item.setAttribute("type", "checkbox");
        item.setAttribute("autocheck", "false");
        item.setAttribute("checked", String(subject.included));
      }
      for (const answer of ["yes", "no", "unknown"] as const) {
        row(answer, strings[answer], () => {
          const enabled = subjects.filter((item) => item.included)
            .map(({ id, version }) => id + " " + version);
          if (observations.length === 12) observations.shift();
          observations.push(
            strings[answer] + " — " + (enabled.join(", ") || strings.none),
          );
        });
      }
      row("end", strings.restore, end);
      observations.forEach((label, index) => row("result-" + index, label));
    } catch {
      interrupted = true;
      end();
      // An unavailable host cannot prevent normal recovery commands.
    }
  }
  return { render, end };
}

function attach(win: RecoveryWindow) {
  if (!normalWindow(win)) return;
  const doc = win.document;
  const tools = doc.getElementById("menu_ToolsPopup");
  if (!tools || doc.getElementById(MENU_ID)) return;

  const strings = (Services.locale.appLocaleAsBCP47.startsWith("ja") ? ja : en)
    .featureRecovery;
  const menu = doc.createXULElement("menu");
  menu.id = MENU_ID;
  menu.setAttribute("label", strings.title);
  const popup = doc.createXULElement("menupopup");
  menu.appendChild(popup);
  let render = 0;
  const activeRender = () =>
    win.document === doc && normalWindow(win) && popup.isConnected &&
      popup.ownerDocument === doc && popup.parentNode === menu &&
      menu.parentNode === tools
      ? render
      : undefined;
  const comparison = policyComparison(win, popup, strings, activeRender);
  let restore: ReturnType<typeof watchTabRestore> | undefined;
  try {
    restore = watchTabRestore(win);
  } catch {
    // Uncertain tab state may suppress reveals, never stop or diagnostics.
  }

  // Read the Core snapshot on each open. No wait for UI extensions, settings
  // pages or host readiness. Windows never share DOM nodes or listeners.
  let expiredStop: string | undefined;
  popup.addEventListener("popupshowing", () => {
    if (activeRender() === undefined) {
      return;
    }
    const token = ++render;
    const epoch = restore?.epoch;
    const tabsReady = () =>
      restore?.registered && restore.phase === "ready" &&
      restore.epoch === epoch;
    const current = (item: Element) =>
      activeRender() === token && item.parentNode === popup;
    popup.replaceChildren();
    const toggle = doc.createXULElement("menuitem");
    toggle.id = MENU_ID + "-startup";
    toggle.setAttribute("label", strings.skip);
    toggle.setAttribute("type", "checkbox");
    toggle.setAttribute("autocheck", "false");
    let displayed = featureRecovery.blockedOnStartup;
    toggle.setAttribute("checked", String(displayed));
    toggle.addEventListener("command", () => {
      if (!current(toggle)) return;
      try {
        // Two windows can display the same old choice. A matching action
        // in the second window must not invert the first window's decision.
        if (featureRecovery.blockedOnStartup === displayed) {
          featureRecovery.setBlockedOnStartup(!displayed);
        }
      } catch {
        Services.prompt.alert(
          win as unknown as mozIDOMWindowProxy,
          strings.title,
          strings.saveError,
        );
      }
      displayed = featureRecovery.blockedOnStartup;
      toggle.setAttribute("checked", String(displayed));
    });
    popup.appendChild(toggle);
    const show = doc.createXULElement("menuitem");
    show.id = MENU_ID + "-show-tab";
    show.setAttribute("label", strings.showTab);
    const target = tabsReady() ? recoverableTab(win) : undefined;
    if (!current(toggle)) return;
    if (target && tabsReady()) {
      const reference = new WeakRef(target);
      const membership = target.getAttribute("floorpWorkspaceId");
      const matches = recoveryIdentity(target);
      show.addEventListener("command", () => {
        const tab = reference.deref();
        if (!tab) return;
        const floorpCanApply = () =>
          current(show) && !!tabsReady() &&
          recoverableTab(win, matches) === tab &&
          tab.getAttribute("floorpWorkspaceId") === membership &&
          current(show) && !!tabsReady();
        if (floorpCanApply()) {
          win.gBrowser?.showTab(tab, { floorpSingleTab: true, floorpCanApply });
        }
      });
    } else {
      show.setAttribute("disabled", "true");
    }
    popup.appendChild(show);
    let revealSplit: ReturnType<typeof splitRecovery>;
    try {
      if (tabsReady()) revealSplit = splitRecovery(win);
    } catch {
      // A closing tab strip cannot take away diagnostics or feature stop.
    }
    if (!current(toggle)) return;
    if (revealSplit && tabsReady()) {
      const split = doc.createXULElement("menuitem");
      split.id = MENU_ID + "-show-split";
      split.setAttribute("label", strings.showSplit);
      split.addEventListener(
        "command",
        () => revealSplit(() => current(split) && !!tabsReady()),
      );
      popup.appendChild(split);
    }
    const suspend = TabVisibilityLease.suspendAction(doc);
    if (suspend) {
      const stop = doc.createXULElement("menuitem");
      stop.id = MENU_ID + "-suspend-visibility";
      stop.setAttribute("label", strings.suspendVisibility);
      stop.addEventListener("command", () => {
        if (!current(stop)) return;
        try {
          suspend();
        } catch {
          // The registry retains the cleanup failure for the next opening.
        }
      });
      popup.appendChild(stop);
    }
    const cleanupFailed = TabVisibilityLease.cleanupFailed(doc);
    const conflict = TabVisibilityLease.conflictReason(doc);
    const reserved = TabVisibilityLease.deniedByAssignment(doc);
    if (cleanupFailed || conflict || reserved) {
      const notice = doc.createXULElement("menuitem");
      notice.id = MENU_ID +
        (cleanupFailed
          ? "-visibility-cleanup"
          : conflict
          ? "-visibility-conflict"
          : "-visibility-reserved");
      notice.setAttribute("disabled", "true");
      notice.setAttribute(
        "label",
        cleanupFailed
          ? strings.visibilityCleanup
          : conflict === "interrupted"
          ? strings.visibilityInterrupted
          : conflict
          ? strings.visibilityConflict
          : strings.visibilityReserved,
      );
      popup.appendChild(notice);
    }
    for (const op of ["update", "rollback"] as const) {
      for (const id of featureRecovery.deferredWindowUpdates(op)) {
        const notice = doc.createXULElement("menuitem");
        notice.id = MENU_ID + "-" + op + "-deferred-" + id;
        notice.setAttribute("disabled", "true");
        notice.setAttribute("label", id + " — " + strings[`${op}Deferred`]);
        popup.appendChild(notice);
      }
    }
    const preview = doc.createXULElement("menuitem");
    preview.id = MENU_ID + "-diagnostics";
    preview.setAttribute("label", strings.diagnostics);
    preview.addEventListener("command", () => {
      if (current(preview)) {
        previewDiagnostics(win, strings);
      }
    });
    popup.appendChild(preview);
    if (expiredStop) {
      const notice = doc.createXULElement("menuitem");
      notice.id = MENU_ID + "-stop-expired";
      notice.setAttribute("disabled", "true");
      notice.setAttribute("label", expiredStop);
      expiredStop = undefined;
      popup.appendChild(notice);
    }
    popup.appendChild(doc.createXULElement("menuseparator"));
    for (const { id, status } of featureRecovery.snapshot()) {
      const item = doc.createXULElement("menuitem");
      item.id = MENU_ID + "-" + id;
      const checkStop = status === "active"
        ? featureRecovery.captureStopTarget(id)
        : undefined;
      const shown = status === "active" && !checkStop ? "unavailable" : status;
      item.setAttribute("label", id + " — " + strings[shown]);
      if (checkStop) {
        const expired = () => {
          const result = checkStop();
          if (result === "unchanged") return false;
          // The popup can close as soon as the command fires. Show this
          // once on its next opening, alongside a fresh stop for the owner.
          expiredStop = id + " — " +
            (result === "replaced" ? strings.stopExpired : strings.unavailable);
          item.setAttribute("label", expiredStop);
          return true;
        };
        item.addEventListener("command", () => {
          if (!current(item) || item.hasAttribute("disabled")) return;
          item.setAttribute("disabled", "true");
          if (expired()) return;
          comparison.end();
          // Returning from a comparison can retire the invoking window or
          // rebuild this menu before the stop was submitted.
          if (!current(item) || expired()) return;
          void featureRecovery.disable(id).catch(() => {
            if (win.closed) return;
            // Another window may have acted on the same active row. Only
            // a confirmed disable retires the warning. A pending stop can
            // still fail and its original command will report that result.
            const latest = featureRecovery.snapshot().find((entry) =>
              entry.id === id
            )?.status;
            let message = strings.disableError;
            if (latest === "disabled" || latest === "stopping") {
              message = id + " — " + strings[latest];
              if (current(item)) item.setAttribute("label", message);
              if (latest === "disabled") return;
            }
            Services.prompt.alert(
              win as unknown as mozIDOMWindowProxy,
              strings.title,
              message,
            );
          });
        });
      } else {
        item.setAttribute("disabled", "true");
      }
      popup.appendChild(item);
      if (
        status === "starting" || status === "failed" ||
        status === "quarantined" || status === "stopped"
      ) {
        const skip = featureRecovery.skipStartupAction(id);
        if (!current(item)) return;
        if (!skip) continue;
        const command = doc.createXULElement("menuitem");
        command.id = MENU_ID + "-skip-" + id;
        command.setAttribute("label", id + " — " + strings.skipTrial);
        command.addEventListener("command", () => {
          if (!current(command) || command.hasAttribute("disabled")) return;
          command.setAttribute("disabled", "true");
          // This changes only future startup. Keep any live comparison.
          try {
            skip();
          } catch {
            if (current(command)) {
              Services.prompt.alert(
                win as unknown as mozIDOMWindowProxy,
                strings.title,
                strings.skipTrialError,
              );
            }
          }
        });
        popup.appendChild(command);
        continue;
      }
      for (const op of ["enable", "update", "rollback"] as const) {
        if (status !== (op === "enable" ? "disabled" : "active")) continue;
        const action = featureRecovery[`${op}Action`](win, id);
        if (!current(item)) return;
        if (!action) continue;
        const command = doc.createXULElement("menuitem");
        command.id = MENU_ID + "-" + op + "-" + id;
        command.setAttribute("label", id + " — " + strings[op]);
        command.addEventListener("command", () => {
          if (!current(command) || command.hasAttribute("disabled")) return;
          command.setAttribute("disabled", "true");
          comparison.end();
          // Restoring an effect can synchronously redraw the menu.
          if (!current(command)) return;
          void action().catch(() => {
            if (current(command)) {
              Services.prompt.alert(
                win as unknown as mozIDOMWindowProxy,
                strings.title,
                strings[`${op}Error`],
              );
            }
          });
        });
        popup.appendChild(command);
      }
    }
    comparison.render();
  });

  // An incomplete menu would suppress a later readiness notification.
  // Publish only after both handlers are installed and undo only our node.
  try {
    win.addEventListener("unload", comparison.end, { once: true });
    tools.appendChild(menu);
    if (import.meta.env.MODE === "test") {
      // Record actual publication, before a driver can connect. A missing
      // performance API must never block recovery.
      try {
        win.performance?.mark("floorp-test-core-recovery-ready");
      } catch {
        // The timing probe will surface a missing mark.
      }
    }
  } catch (error) {
    try {
      if (menu.parentNode === tools) menu.remove();
    } finally {
      win.removeEventListener("unload", comparison.end);
    }
    throw error;
  }
}

export function installFeatureRecoveryMenu() {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") return;
  function register(
    win: Window & {
      gBrowserInit?: { delayedStartupFinished?: boolean };
    },
    notified: boolean,
  ) {
    try {
      if (notified || win.gBrowserInit?.delayedStartupFinished) attach(win);
    } catch {
      // A closing document must not skip its already-ready peers. They
      // won't receive a second delayed startup notification.
      console.error("[FeatureHost] recovery menu unavailable");
    }
  }
  Services.obs.addObserver((subject) => {
    if (subject) register(subject as unknown as Window, true);
  }, "browser-delayed-startup-finished");
  const windows = Services.wm.getEnumerator("navigator:browser");
  while (windows.hasMoreElements()) {
    register(windows.getNext() as unknown as Window, false);
  }
}
