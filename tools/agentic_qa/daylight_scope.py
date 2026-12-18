# SPDX-License-Identifier: MPL-2.0
"""Shared, fail-closed Daylight applicability for a complete GitHub PR file list.

The caller must bind the complete list to the reviewed base/head. True only
nominates a PR for independent scope review. It never approves a case or a
release. .github/daylight/inject.sh injects the Floorp product into Daylight,
so even apparently unrelated shipping UI is shared. The common loader selects
./*/index.ts, while bridge/loader-features/loader/test/index.ts discovers
these browser tests in test mode. Keep this explicit list small and recheck
the loaders before adding paths. Neither a directory nor a suffix is enough.
"""

import re


_ISOLATED = frozenset("browser-features/chrome/common/" + name for name in (
    "panel-sidebar/test/panelSidebarLayout.test.ts",
    "panel-sidebar/test/panelSidebarOverlay.test.ts",
    "panel-sidebar/test/README.md",
    "split-view/test/splitViewUtilities.test.ts",
    "split-view/test/split-view-tab-width.test.ts",
    "tab-stacks/test/tabStacksFoundation.test.ts",
    "tab-stacks/test/tabStacksInteractions.test.ts",
    "tab-stacks/test/README.md",
    "workspaces/test/workspacesBackupHelpers.test.ts",
    "workspaces/test/workspacesBackupQaG4TabContent.test.ts",
    "workspaces/test/last-tab-regression.md",
))
_HUNK = re.compile(r"@@ -[0-9]{1,9}(?:,([0-9]{1,9}))? \+[0-9]{1,9}(?:,([0-9]{1,9}))? @@(?: .*)?")
# Additional vetoes, never used to infer safety of an unknown path.
_SENSITIVE = re.compile(
    r"daylight|webauthn|passkey|authenticat|credential|registration|register|branding|update|"
    r"signing|signature|release|publish|distribution|installer|workflow|github|dependency|"
    r"\b(?:import|export|require|npm|jsr|deno|ci|mar|fido2?|usb|oauth|auth)\b", re.I,
)


def _complete(change: dict) -> bool:
    added, removed = change.get("additions"), change.get("deletions")
    patch = change.get("patch")
    if (type(added) is not int or type(removed) is not int or min(added, removed) < 0
            or not 0 < added + removed <= 500 or not isinstance(patch, str)
            or not 0 < len(patch) <= 64000 or not patch.startswith("@@ ")
            or "\x00" in patch or "\r" in patch):
        return False
    # The worker projects GitHub rows to additions/deletions without changes.
    count = change.get("changes", added + removed)
    if type(count) is not int or count != added + removed:
        return False
    before = after = 0
    for line in patch.removesuffix("\n").split("\n"):
        match = _HUNK.fullmatch(line)
        if match:
            if before or after:
                return False
            before, after = (int(n or 1) for n in match.groups())
        elif line.startswith(" "):
            before -= 1
            after -= 1
        elif line.startswith(("+", "-")):
            # Inspect both sides of every hunk, even on an allowed UI path.
            # A sensitive deletion also keeps all Daylight obligations.
            if _SENSITIVE.search(line):
                return False
            if line.startswith("+"):
                after -= 1
                added -= 1
            else:
                before -= 1
                removed -= 1
        else:
            return False
        if min(before, after, added, removed) < 0:
            return False
    return before == after == added == removed == 0


# These ordinary UI modules may be nominated for independent review.
# Eligibility never substitutes for Mira's signed decision on the full patch.
_UI = re.compile(r"browser-features/chrome/common/(?:panel-sidebar|vertical-tabs|tab-stacks|workspaces|split-view)/"
                 r"(?:[A-Za-z0-9-]+/)*[A-Za-z0-9-]+\.(?:tsx?|css|scss)")


def isolated_from_daylight(changes: list[dict]) -> bool:
    """Only complete, modified, unique UI or test files may be isolated."""
    if not isinstance(changes, list) or not 0 < len(changes) <= len(_ISOLATED):
        return False
    seen = set()
    for change in changes:
        if not isinstance(change, dict):
            return False
        path = change.get("filename")
        if (not isinstance(path, str) or path in seen
                or (path not in _ISOLATED and (not _UI.fullmatch(path) or _SENSITIVE.search(path)))
                or change.get("status") != "modified" or change.get("previous_filename") is not None
                or not _complete(change)):
            return False
        seen.add(path)
    return True
