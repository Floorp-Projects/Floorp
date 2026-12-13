// SPDX-License-Identifier: MPL-2.0

// Restored chrome attributes are available even when neither layout
// feature has started. Reading them must never initialize a feature.
export const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";

export function sameTabWorkspace(left: string | null, right: string | null) {
  if (left === right) return true;
  if (!left || !right) return false;
  // Older sessions can contain a brace-wrapped UUID. Do not infer a
  // membership for an unassigned pane or repair partial annotations.
  const unwrap = (id: string) => id.replace(/^\{(.+)\}$/, "$1");
  return unwrap(left) === unwrap(right);
}
