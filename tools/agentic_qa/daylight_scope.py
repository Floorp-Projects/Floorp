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

import hashlib
import posixpath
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


def _complete(change: dict, *, scan=True, product=False) -> bool:
    added, removed = change.get("additions"), change.get("deletions")
    patch = change.get("patch")
    if (type(added) is not int or type(removed) is not int or min(added, removed) < 0
            or not 0 < added + removed <= (30000 if product else 500) or not isinstance(patch, str)
            or not 0 < len(patch) <= (1048576 if product else 64000) or not patch.startswith("@@ ")
            or any(c in patch for c in "\x00\r\v\f\x1c\x1d\x1e\x85\u2028\u2029")):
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
            if scan and _SENSITIVE.search(line):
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


# Changes to an isolated browser scenario may travel with its specification,
# extra steps and hosted adapter. Exclude controller, signing and device code.
_ROOT = "browser-features/chrome/common/"
_AREA = (r"(?:panel-sidebar|vertical-tabs|tab-stacks|workspaces|split-view|pwa|context-menu|"
         r"mouse-gesture|tabbar|tab-inline-edit|tab-strip-wheel-guard|window-drag|statusbar|"
         r"browser-tab-color|flex-order|reverse-sidebar-position|zen-mode|firefox-sidebar)")
_UI = re.compile(_ROOT + _AREA + r"/(?:[A-Za-z0-9-]+/)*[A-Za-z0-9-]+\.(?:tsx?|css|scss)")
_TEST = re.compile(_ROOT + _AREA + r"/test/[A-Za-z0-9-]+(?:\.test\.ts|\.md)")
_MATRIX = re.compile("browser-features/pages-settings/src/app/" + _AREA + r"/_qa/cases\.yaml")
_ADAPTER = re.compile(r"tools/agentic_qa/(?:test_)?auto_(?:address|apps|layout|panel|tabs)\.py")
_CRITICAL = re.compile(r"channel|installer|product.?id|update(?:r|service|url|settings)|"
                       r"appinfo|appconstants|chromeutils|services\.|"
                       r"component[s]?\.|__import__|eval\s*\(|\bexec\s*\(|\bfetch\s*\(|"
                       r"subprocess|ctypes|(?:os|sys)\.|shell|resource://|chrome://", re.I)
_IMPORT = re.compile(r"""import\s*\{[\w,\s]+\}\s*from\s*["'](\.{1,2}/[\w./-]+)["'];?""")
_HARNESS = "browser-features/chrome/test/utils/test_harness.ts"


def _critical(text):
    if _CRITICAL.search(text):
        return True
    for word in re.findall(r"\w+", text.lower()):
        last = word.rfind("pref")
        if last >= 0 and ("set" in word[:last] or "clear" in word[:last]):
            return True
    return False


def _local(row, paths):
    path = row["filename"]
    if path in _ISOLATED:
        return (row["status"] == "modified" and _complete(row)
                and not any(_critical(line) for line in row["patch"].split("\n")
                            if line.startswith(("+", "-"))))
    ui, test = _UI.fullmatch(path), _TEST.fullmatch(path)
    adapter, matrix = _ADAPTER.fullmatch(path), _MATRIX.fullmatch(path)
    if not (ui or test or adapter or matrix) or _SENSITIVE.search(path) or _critical(path):
        return False
    if not _complete(row, scan=False):
        return False
    if row["status"] == "added" and (matrix or adapter or path.endswith("/index.ts")
                                    or row["deletions"] or not row["patch"].startswith("@@ -0,0 +1")):
        return False
    # Check removals too. Only static, local bindings to another reviewed file
    # (or the fixed browser test harness) may extend the dependency graph.
    for side in "+-":
        text = "\n".join(line[1:] for line in row["patch"].split("\n") if line.startswith(side))
        if matrix and text and (side == "-" or not all(
                re.fullmatch(r"      - [A-Za-z0-9][^:\n]*", line) for line in text.split("\n"))):
            return False
        if path.endswith(".md"):
            text = re.sub(r"\b[Rr]equire (?=[a-z])", "", text)
        if adapter:
            # Moving an unchanged privileged call inside a hosted scenario
            # does not introduce a dependency. Compare both sides as multisets.
            opposite = "-" if side == "+" else "+"
            prior = [line[1:].strip() for line in row["patch"].split("\n")
                     if line.startswith(opposite)]
            retained = []
            for line in text.split("\n"):
                if _critical(line) and line.strip() in prior:
                    prior.remove(line.strip())
                else:
                    retained.append(line)
            text = "\n".join(retained)
        if _critical(text):
            return False
        if ui or test:
            for match in _IMPORT.finditer(text):
                if _SENSITIVE.search(match[0].removeprefix("import")):
                    return False
                target = posixpath.normpath(posixpath.join(posixpath.dirname(path), match[1]))
                if test and target == _HARNESS:
                    continue
                if (target not in paths or not _UI.fullmatch(target)
                        or path.split("/")[3] != target.split("/")[3]):
                    return False
            text = _IMPORT.sub("", text)
            text = re.sub(r"(?m)^export (?=(?:async )?function \w+\()", "", text)
            if re.search(r"\bfrom\s*['\x22]|\bimport\b|\\u[0-9a-fA-F]{4}", text):
                return False
        if adapter:
            text = re.sub(r"\brequire\((?!\s*['\x22])", "(", text)
        if _SENSITIVE.search(text):
            return False
    return True


def isolated_from_daylight(changes: list[dict]) -> bool:
    """Nominate complete, isolated changes. Mira must independently confirm."""
    if not isinstance(changes, list) or not 0 < len(changes) <= 24:
        return False
    paths = set()
    for row in changes:
        if (not isinstance(row, dict) or not isinstance(row.get("filename"), str)
                or row["filename"] in paths or row.get("status") not in ("modified", "added")
                or row.get("previous_filename") is not None):
            return False
        paths.add(row["filename"])
    # Offline plan generation has no packaging or delivery callers. Only
    # existing generator files qualify; policy, runners and workflows do not.
    # Treat both sides of every changed line as evidence, including deletions.
    if paths <= {"tools/agentic_qa/design.py", "tools/agentic_qa/test_design.py"}:
        return all(row["status"] == "modified" and _complete(row)
                   and not re.search(r"(?im)^[+-].*(?:device|channel|product|runtime|packag|"
                                     r"build|dependenc|subprocess|\bopen\b|__|\\[ux])", row["patch"])
                   for row in changes)
    # New modules must be reachable through a changed existing UI, never
    # nominated solely by adding a file with a plausible suffix.
    features = {p.split("/")[3] for p in paths if _UI.fullmatch(p)}
    for row in changes:
        path = row["filename"]
        if not _local(row, paths):
            return False
        if _TEST.fullmatch(path) and path not in _ISOLATED and path.split("/")[3] not in features:
            return False
        if _MATRIX.fullmatch(path) and path.split("/")[4] not in features:
            return False
        if _ADAPTER.fullmatch(path) and not features:
            return False
    for row in changes:
        path = row["filename"]
        if row["status"] == "added" and _UI.fullmatch(path):
            if not any(other["status"] == "modified" and _UI.fullmatch(other["filename"])
                       and any(posixpath.normpath(posixpath.join(posixpath.dirname(other["filename"]), m[1])) == path
                               for m in _IMPORT.finditer("\n".join(line[1:] for line in other["patch"].split("\n")
                                                                  if line.startswith("+"))))
                       for other in changes):
                return False
    return True


# Risk floors for the protected controller. Changing the distribution pipeline
# can affect every installation path. New device cases must be mapped first.
ALL = frozenset("daylight." + key for key in (
    "update-route", "signed-full-update", "full-mar-package", "product-isolation",
    "elevated-channel", "macos-channel", "scheduled-delivery", "update-feed-publication",
    "beta-train"))
UPDATES = ALL - {"daylight.full-mar-package"}
IMPACT = {
    "shared_updater": UPDATES,
    "branding": frozenset({"daylight.product-isolation", "daylight.update-route",
                           "daylight.signed-full-update"}),
    **dict.fromkeys(("daylight", "signing", "packaging", "registration",
                     "authentication", "related_ci", "dependencies"), ALL),
}
_PRODUCT = re.compile(
    r"^(?:\.github/(?:daylight/|patches/floorp-runtime/|workflows/)|native/|static/branding/|"
    r"floorp-runtime\.lock\.json$|deno\.lock$|package\.json$)|"
    r"daylight|updater|update[-_]?(?:service|route|channel)|installer|signing|branding|product[-_]?id", re.I)


# Only QA control-plane code. Never admit product runners, build definitions,
# release files, case matrices, or measurement workflows. The closed browser
# operation adapter is admitted only under the companion-test rule below.
_OFFLINE = frozenset("tools/agentic_qa/" + name for name in (
    "README.md", "controller.py", "contract.py", "daylight_scope.py", "design.py",
    "design_context.py", "design_schema.py", "dynamic_browser.py", "dynamic_schema.py",
    "evidence_summary.py", "infra_checks.py", "mira_audit.py", "mira_policy.md",
    "mira_worker.py", "preflight_evidence.py", "queue_status.py", "scope.py",
    "verification.py", "test_controller.py", "test_design.py", "test_dynamic_browser.py",
    "test_flexible.py", "test_mira_worker.py", "test_queue_status.py", "test_workflows.py",
    "test_design_context.py", "test_mira_audit.py", "test_infra_checks.py",
)) | {".github/workflows/agentic_qa.yml", ".github/workflows/agentic_qa_pr.yml",
      ".github/workflows/agentic_qa_queue.yml"}


# The fixed browser measurement vocabulary is executable adapter code. Offline
# review may consider it only with its companion contract test in the same change.
_MEASUREMENT_TEST = "tools/agentic_qa/test_dynamic_browser.py"
_MEASUREMENT_SOURCES = frozenset("tools/agentic_qa/" + name for name in (
    "dynamic_browser.py", "dynamic_schema.py"))


# Signed host-runner migrations are isolated from ordinary control-plane edits.
# Pin complete diff hunks, including every context line, header and command.
# This only selects the audit plan. Never infer approval from a matching digest.
# Reproduction and source revisions are documented in README.md.
_RUNNER_PROTOCOL = {
    ".github/workflows/colocated_runner_test.yml": "47a3c3e6f1424ae658ae516618e9d0002382a4919454d7f32057b27a222b9fa2",
    "tools/src/colocated_test_runner.ts": "50f12a9a7ad05fb29404a59897e7f2315cbaf579a89b3cfe4fcde230857af04b",
    "tools/src/colocated_test_runner.test.ts": "7bcbe09de6aabc407c7ef54cf9fc03a29a1a4db0f817501616a7bf7646858fae",
}


# Only the complete reviewed settings and workspace stabilization patch.
_FIXTURE_PROTOCOL = {
    "browser-features/chrome/common/workspaces/test/workspacesBackupQaG1Capture.test.ts": "63d4577cc67fb1b1c05a926442974c99a76bd6e86bc806cce9cff091085aab16",
    "browser-features/chrome/common/workspaces/test/workspacesBackupQaG1LimitsTabs.test.ts": "a6980eb4e8c8da802e7c9b26ba947ffa92f604bc934f40ed39ea65512ebffbf9",
    "browser-features/chrome/common/workspaces/test/workspacesBackupQaG8Perf.test.ts": "30dc8ee91c202deabba97415278c28516ea1c366ac5ef0313279988a09b42e8c",
    "browser-features/pages-settings/test/integration/advanced.test.ts": "fce5e74655e81c74708b79a0da2ffc1d1d2251bb1e3303e72fd18307f2acc2ca",
    "browser-features/pages-settings/test/integration/settings.test.ts": "e0738515afb3f63f3a37cc552e42075e16531948463a6bb28f044bdf30346d29",
    "libs/ui/test/page-fixture.ts": "3e98a2ba5038e33a883e5c464079dea700bb3e507ac5e790d98da7e72c56e12f"
}


def fixture_protocol(changes):
    return (type(changes) is list and len(changes) == len(_FIXTURE_PROTOCOL)
            and all(type(r) is dict and type(r.get("filename")) is str
                    and r.get("status") == "modified" and r.get("previous_filename") is None
                    and _complete(r, scan=False) for r in changes)
            and {r["filename"] for r in changes} == set(_FIXTURE_PROTOCOL)
            and all(hashlib.sha256(r["patch"].encode()).hexdigest() == _FIXTURE_PROTOCOL[r["filename"]]
                    for r in changes))


def offline_paths(changes):
    if fixture_protocol(changes):
        return True
    if type(changes) is not list or not 0 < len(changes) <= len(_OFFLINE):
        return False
    # Select the same receipt policy before and after missing-patch recovery.
    if any(type(r) is dict and type(r.get("filename")) is str and r["filename"] in _RUNNER_PROTOCOL
           for r in changes):
        return (len(changes) == len(_RUNNER_PROTOCOL)
                and all(type(r) is dict and type(r.get("filename")) is str and r.get("status") == "modified"
                        and r.get("previous_filename") is None for r in changes)
                and {r["filename"] for r in changes} == set(_RUNNER_PROTOCOL))
    seen = set()
    for row in changes:
        if type(row) is not dict:
            return False
        path = row.get("filename")
        if (type(path) is not str or path not in _OFFLINE or path in seen
                or row.get("previous_filename") is not None
                or not (row.get("status") == "modified" or
                        row.get("status") == "added" and path.startswith("tools/agentic_qa/test_"))):
            return False
        seen.add(path)
    if seen & _MEASUREMENT_SOURCES and _MEASUREMENT_TEST not in seen:
        return False
    return True


def offline_only(changes):
    return (offline_paths(changes)
            and all(_complete(row, scan=False, product=True) for row in changes)
            and sum(len(row["patch"].encode()) for row in changes) <= 110000
            and all(row["filename"] not in _RUNNER_PROTOCOL or
                    hashlib.sha256(row["patch"].encode()).hexdigest() == _RUNNER_PROTOCOL[row["filename"]]
                    for row in changes))


def floor(changes):
    """Return None for unclassified changes. Never infer safety from silence."""
    if isolated_from_daylight(changes):
        return frozenset()
    if not isinstance(changes, list) or not changes:
        return None
    other, paths = [], set()
    for row in changes:
        if (not isinstance(row, dict) or row.get("status") not in ("modified", "added", "removed", "renamed")
                or not isinstance(row.get("filename"), str) or row["filename"] in paths):
            return None
        paths.add(row["filename"])
        product = bool(_PRODUCT.search(row["filename"]))
        previous = row.get("previous_filename")
        if row["status"] == "renamed":
            if not product or not isinstance(previous, str) or previous in paths or not _PRODUCT.search(previous):
                return None
            paths.add(previous)
        elif previous is not None:
            return None
        # Larger inputs can only mandate all devices, never authorize exclusions.
        if not _complete(row, scan=False, product=product):
            return None
        if not product:
            other.append(row)
    if other and (len(other) == len(changes) or not isolated_from_daylight(other)):
        return None
    return ALL


def selected(marker):
    if marker == "UNAFFECTED":
        return set()
    if not marker.startswith("AFFECTED:"):
        raise ValueError("Daylight impact unresolved: manual review required")
    areas = marker.removeprefix("AFFECTED:").split(",")
    if areas != sorted(set(areas)) or not set(areas) <= IMPACT.keys():
        raise ValueError("Invalid Daylight impact: manual review required")
    return set().union(*(IMPACT[area] for area in areas))
