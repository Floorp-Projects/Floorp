// SPDX-License-Identifier: MPL-2.0

// Called only for mutable, assigned tabs. The adapter resolves membership
// locally and Core checks the cursor, identity and ownership before applying.
export function workspaceVisibility(
  membership: "current" | "other" | "unavailable",
  state: {
    readonly selected: boolean;
    readonly hidden: boolean;
    readonly hiddenByOwner: boolean;
  },
): "show" | "hide" | "keep" {
  switch (membership) {
    case "current":
      return state.hidden ? "show" : "keep";
    case "other":
      // Include restored hidden tabs so Core can verify and assume their
      // ownership, then release them if this controller stops.
      return state.selected ? "keep" : "hide";
    case "unavailable":
      // External replacement may remove a workspace. Release only our
      // own hide without assigning the member to another workspace.
      return state.hiddenByOwner ? "show" : "keep";
  }
}
