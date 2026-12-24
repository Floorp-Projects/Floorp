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
    "elevated-channel", "macos-channel", "scheduled-delivery"))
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
# release files, case matrices, or the workflow that produces measurements.
_OFFLINE = frozenset("tools/agentic_qa/" + name for name in (
    "README.md", "controller.py", "contract.py", "daylight_scope.py", "design.py",
    "design_context.py", "design_schema.py", "evidence_summary.py", "infra_checks.py",
    "mira_audit.py", "mira_policy.md", "mira_worker.py", "preflight_evidence.py",
    "queue_status.py", "scope.py", "verification.py", "test_controller.py",
    "test_design.py", "test_flexible.py", "test_mira_worker.py", "test_queue_status.py",
    "test_workflows.py", "test_design_context.py", "test_mira_audit.py", "test_infra_checks.py",
)) | {".github/workflows/agentic_qa.yml", ".github/workflows/agentic_qa_pr.yml",
      ".github/workflows/agentic_qa_queue.yml"}


# The CI caller also hosts mandatory checks. Only admit explicit launch
# transitions, each in its original context. Review the full diff independently.
_HOST = frozenset({"tools/src/colocated_test_runner.ts", "tools/src/colocated_test_runner.test.ts"})
_INTEGRATION = ".github/workflows/colocated_runner_test.yml"
_MAC_SELECTOR = ("    runs-on: ${{ (github.event_name == 'pull_request' || "
                 "github.event_name == 'merge_group') && 'macos-26-intel' || 'macos-latest' }}")


def _launch_contract():
    # Match contiguous replacements, never arbitrary commands in a run block.
    # Require the Linux collect, wait, resume, coverage and log edits together.
    return {
        "mac": ("needs.smoke.outputs.mac == 'true'", "-    runs-on: macos-latest\n+" + _MAC_SELECTOR),
        "collect": ("--layer all", "-          deno task test \\\n+          FLOORP_CI_RETRY=collect deno task test \\"),
        "wait": ("--allow-net=127.0.0.1", """-          wait "$TEST_PID"
+          suite_status=0
+          wait "$TEST_PID" || suite_status=$?
+          if [[ "$suite_status" != 0 && "$suite_status" != 75 ]]; then exit "$suite_status"; fi"""),
        "resume": ("tools/src/mouse_gesture_wheel_x11_e2e.ts", """+          if [[ "$suite_status" == 75 ]]; then
+            cleanup
+            unset FELES_PID
+            FLOORP_CI_RETRY=resume deno task test --layer all --timeout-ms 1800000 --startup-timeout-ms 180000
+          fi"""),
        "coverage": ("const expectedTaskCount = lock.source.tests.totalTasks;", """-            const coverage = [...log.matchAll(
+            const retried = log.includes("[META] retry=true");
+            const fullRun = retried ? await Deno.readTextFile("logs/test/first-attempt.log") : log;
+            if (retried && !fullRun.trimEnd().endsWith("[META] exitCode=75")) throw new Error("Missing retry request");
+            const coverage = [...fullRun.matchAll("""),
        "logs": ("_dist/ci-combined-browser-test.log", "-            logs/test/latest.log\n+            logs/test/*.log"),
    }


def _launch_edits(patch):
    allowed = _launch_contract()
    if not isinstance(patch, str) or not patch.startswith("@@ "):
        return False
    seen = set()
    for hunk in re.split(r"(?m)^@@ ", patch)[1:]:
        lines = hunk.split("\n")[1:]
        changed = [i for i, line in enumerate(lines) if line.startswith(("+", "-"))]
        if not changed:
            return False
        block = "\n".join(lines[changed[0]:changed[-1] + 1])
        for name, (anchor, replacement) in allowed.items():
            context = lines[changed[-1] + 1:] if name in {"collect", "wait", "logs"} else lines[:changed[0]]
            if name == "resume":
                context = context[-1:]
            if block == replacement and name not in seen and any(
                    line.startswith(" ") and anchor in line for line in context):
                seen.add(name)
                break
        else:
            return False
    return seen in ({"mac"}, set(allowed) - {"mac"}, set(allowed))


def _host_edits(row):
    # Scope limits, not a proof of TypeScript semantics. The signed audit and
    # live CI still have to examine and execute the implementation.
    hunks = [h.split("\n")[1:] for h in row["patch"].rstrip("\n").split("\n@@ ")]
    removed = [line[1:] for h in hunks for line in h if line.startswith("-")]
    added = [[line[1:] for line in h if line.startswith("+")] for h in hunks]
    if row["filename"].endswith(".test.ts"):
        if removed or len(hunks) != 2 or row["additions"] > 250:
            return False
        imports, tests = added
        return (imports == ["  exactCollection,", "  retryFiles,", "  rotateTestProfile,", "  runWithRetry,"]
                and hunks[1][:3] == ['     "Previous test browser still listening",', '   );', ' });']
                and all(line.startswith("+") for line in hunks[1][3:])
                and sum(line.startswith('Deno.test("') for line in tests) >= 3
                and any("assertRejects(" in line for line in tests)
                and not any("Deno.exit" in line or ".ignore" in line for line in tests))
    if (len(hunks) != 5 or row["additions"] > 250 or
            removed != ["async function main(batch?: string[]): Promise<number> {",
                        "      if (await main(batch) !== 0) failed = true;"]):
        return False
    helpers, marker, collection, failure, dispatch = added
    return ("   const startedAt = new Date();" in hunks[0]
            and "const RETRY = 75;" in helpers and "async function main(" in helpers
            and marker == ['  if (retrying) logLines.push("[META] retry=true");']
            and "       const browserResults = browserCollection.results;" in hunks[2]
            and collection[:1] == ["      if (retrying && !exactCollection(browserCollection, targetRels)) {"]
            and "        throw new Error(" in collection
            and hunks[3][1:3] == ["       if (failed > 0) {", "         exitCode = 1;"]
            and "          if (retry.length) exitCode = RETRY;" in failure
            and "     if (failed) Deno.exit(1);" in hunks[4]
            and "        if (await retryBrowserFiles(retry)) failed = true;" in dispatch
            and "    Deno.exit(await retryBrowserFiles(files));" in dispatch
            and not any(re.search(r"Deno\.exit\s*\(\s*0|exitCode\s*=\s*0|Deno\.Command", line)
                        for block in added for line in block))


def offline_paths(changes):
    if type(changes) is not list or not 0 < len(changes) <= len(_OFFLINE):
        return False
    if any(type(row) is dict and row.get("filename") in (*_HOST, _INTEGRATION) for row in changes):
        paths = [row.get("filename") for row in changes if type(row) is dict]
        return (len(paths) == len(changes) and all(type(p) is str for p in paths)
                and len(set(paths)) == len(paths) and set(paths) <= _HOST | {_INTEGRATION}
                and (not _HOST.intersection(paths) or _HOST.issubset(paths))
                and all(row.get("status") == "modified" and row.get("previous_filename") is None
                        for row in changes))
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
    return True


def offline_only(changes):
    return (offline_paths(changes)
            and all(_complete(row, scan=False, product=True) for row in changes)
            and sum(len(row["patch"].encode()) for row in changes) <= 110000
            # Policy selection above must not depend on patch availability.
            # Enforce patch shape here, after recovery and hunk count checks.
            and all(_launch_edits(row["patch"]) if row["filename"] == _INTEGRATION
                    else _host_edits(row) if row["filename"] in _HOST else True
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
