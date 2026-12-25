// SPDX-License-Identifier: MPL-2.0
import type { Panel, Panels } from "./type.ts";
import { supportsUnreadBadge } from "./unread-badge.ts";

/** The destination approved when an owning window creates a panel host. */
export function panelLoadIdentity(panel: Panel): string {
  return JSON.stringify([panel.type, panel.url, panel.userContextId ?? 0]);
}

/** Revalidate deferred loads against the host's immutable approval snapshot. */
export function approvedPanelLoad(
  panels: Panels,
  id: string,
  identity: string | null,
  backgroundOnly: boolean,
  allowBackground: boolean,
): Panel | undefined {
  const panel = panels.find((item) => item.id === id);
  if (!panel || panel.type !== "web" || panelLoadIdentity(panel) !== identity) {
    return;
  }
  if (
    backgroundOnly && (!allowBackground || !panel.loadAtStartupForBadges ||
      !supportsUnreadBadge(panel.url ?? ""))
  ) return;
  return panel;
}

/** Apply the choice shown in a menu only to the identity that menu targeted. */
export function applyPanelStartupChoice(
  panels: Panels,
  target: Panel,
  enabled: boolean,
): Panels {
  const identity = panelLoadIdentity(target);
  if (
    !panels.some((panel) =>
      panel.id === target.id && panelLoadIdentity(panel) === identity
    )
  ) return panels;
  return panels.map((panel) =>
    panel.id === target.id && panelLoadIdentity(panel) === identity
      ? { ...panel, loadAtStartupForBadges: enabled }
      : panel
  );
}

/** Identity shown by a panel action, including an extension destination. */
export function samePanelTarget(left: Panel, right: Panel): boolean {
  return panelLoadIdentity(left) === panelLoadIdentity(right) &&
    (left.extensionId ?? "") === (right.extensionId ?? "");
}
