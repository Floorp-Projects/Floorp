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
import subprocess
import sys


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


# Complete, separately reviewed Daylight release-automation migration. Each
# tuple is (status, base mode, base blob, head mode, head blob). Git blob IDs
# are content pins, not names or digests of a rendering; absent entries are
# null because the file is added. Keep this list exact: a mixed, renamed,
# removed, symbolic-link, QA-control or unknown-path change is not eligible.
_DAYLIGHT_AUTOMATION = {
    '.github/daylight/README.md': ('modified', '100644', '653c1ad2ee53056622911ba4ae8a1f46203044a9', '100644', 'd6b63d0cb6aa1bd83ec5266b69865ebc975fd791'),
    '.github/daylight/beta.json': ('added', None, None, '100644', '0210713652c294c49fdcd8afa179104d0110c157'),
    '.github/daylight/beta.py': ('added', None, None, '100644', '8d391675b3ed89a62473c3e7ea02df102b0a3a7f'),
    '.github/daylight/beta_pin.py': ('added', None, None, '100644', 'ea4b721877393252dbdb0848f946444643485e0d'),
    '.github/daylight/build.sh': ('modified', '100644', '1925e3c9d536b3f45815c08caaa2b1e98f472ddd', '100644', 'a2bd8d0888c713782545f21bc1d57680ede10876'),
    '.github/daylight/check.py': ('modified', '100644', 'd8670eb088d8e0d5ba3ee6e6a5f28d31e4ea0595', '100644', '21cb72c5f66da37198b74fefc190b0359acd69d6'),
    '.github/daylight/delivery.py': ('modified', '100644', 'bcc4af2c17ba68ed48a77275efbd324b05bc7df9', '100644', 'a0382cfb1d4eb14d2c8b5fcebd7c0fe4dc222e82'),
    '.github/daylight/fixtures/daylight-update-feed.json': ('added', None, None, '100644', '0beb8f60c034dab42a83f35c722eafd129810ebe'),
    '.github/daylight/fortnight.py': ('modified', '100644', '201d61f2577c030d9ceaaec32ac9f37c694080fd', '100644', '37a4e0d10c00551142478a48cd8ea3d9aed43756'),
    '.github/daylight/full_mar.py': ('modified', '100644', '13be17cdab68b90a564373963ab6223c1c4c7b73', '100644', '322174ac54265524c4602c3e24dbd9a589a8694c'),
    '.github/daylight/native.py': ('modified', '100644', '6afde61da5589eb6e4c9f6fa2fa00fbc73d96c1d', '100644', 'a6778cecacf8900720038a07dd444c5d8833e882'),
    '.github/daylight/release_feed.py': ('added', None, None, '100644', '57ed95f7691d97c1a890bc4831fc1d9d2d12dcbc'),
    '.github/daylight/test_admission.py': ('modified', '100644', '9037b931c08453432685018be1398f6ab495881d', '100644', 'a3a19178af9ffbb03573ccd875c0b2a1c32f2ef6'),
    '.github/daylight/test_beta.py': ('added', None, None, '100644', '4d5d5b063c7c679ab162bccbe18ea76dca4bcea3'),
    '.github/daylight/test_cycle.py': ('modified', '100644', '9d3766c5ac9a2d2a69e3643b8694db0f288271ce', '100644', '0a44375d5bb459be107d4a8f2e1cd18ba24823a8'),
    '.github/daylight/test_delivery_proof.py': ('added', None, None, '100644', '6303906db818e5d42bb9ebc1645a5bcbe8c0fcdc'),
    '.github/daylight/test_fortnight.py': ('modified', '100644', '11e23d69ec7c96c9d531c8ed35a73fa1ae636905', '100644', '20a0ff9e1518f6b6a174f553fe24ba4da46c442c'),
    '.github/daylight/test_full_mar.py': ('modified', '100644', '5e3a5bec8e9bd097797a3e84d2dfbe24faae402e', '100644', '62509d156f10cf73646444685b2eafca1cccdbac'),
    '.github/daylight/test_native.py': ('modified', '100644', '14556b372430800df5b0b0e8725f54958767e145', '100644', '1dcf740331e5a5dd5b9cc4dfa3346c23a2f051ba'),
    '.github/daylight/test_release_feed.py': ('added', None, None, '100644', '85a831627bf201ce0fc60a568e7f8f10d15d684c'),
    '.github/daylight/test_universal.sh': ('modified', '100644', '8289e111c273583a4cee1a1d7aeab638c3d9362c', '100644', 'b7063b9055467d9b343fcf9b2410c73f3b12c887'),
    '.github/daylight/test_update_feed.py': ('added', None, None, '100644', '1be39b4efac102bb76b2b32b9384245d79be2ba0'),
    '.github/daylight/universal.sh': ('modified', '100644', 'dfcc2500c6985b8b878b99a461b22ae6637c1125', '100644', '8b12dc7e546c229647c3190d01656bdfa633a8a1'),
    '.github/daylight/update_feed.py': ('added', None, None, '100644', '8504a6a15cc2a25137e11d1b267f4be0631b2f02'),
    '.github/workflows/daylight-beta.yml': ('added', None, None, '100644', '38b2d84fc0f20d2e0ec3f3d931a2d2bd17149e38'),
    '.github/workflows/daylight-deliver.yml': ('modified', '100644', '6616fa0a1398a0df405ef8fc510ccc60ca95e975', '100644', '1b33961bc1b64e4ce27ef0c83ab1fac83ea81016'),
    '.github/workflows/daylight-feed-signal.yml': ('added', None, None, '100644', 'e17093d9ecb088d591e68551c4c2bafa282ef8cf'),
    '.github/workflows/daylight-os-tests.yml': ('modified', '100644', 'be50e7c18ad967a33d8578d974f0552cbe6a01f5', '100644', '205b01c32ccd67a9ee2657cc4b53a7faa9d7f9df'),
    'docs/development/architecture-overview.mdx': ('modified', '100644', '29966b257a2a439210c0ca9ccb244999a8dd2fa7', '100644', '2d27394315ce03b9ce6ccbac5becc0243a44b5fd'),
    'docs/development/reference/source-inventory.mdx': ('modified', '100644', '54bbae7bda4fba576427d354594bdbe10862252a', '100644', '50efdf7ec99ef59cb7032514167ca54758b72273'),
    'tools/experimental-candidate.ts': ('modified', '100644', 'e65264894170db47e5b957496dbed79379c90c84', '100644', '0bf0efb60181a137403dd9d6e909166bc7a5c644'),
    'tools/src/experimental_candidate.test.ts': ('modified', '100644', '19c26bcf06f5a5616933a11d21193d56182af95b', '100644', '1dfca6fda07b2b6c5f08195b69a6f6d6fd225e4f'),
    'tools/src/experimental_candidate.ts': ('modified', '100644', 'fb8a37109eb4c8a308e6ceaacb09b3b68ccd4fb0', '100644', '84d4793fe953c667d3f8fa515932c7efef92a255'),
}

DAYLIGHT_TEST_WORKFLOW = ".github/workflows/daylight-os-tests.yml"
_DAYLIGHT_BETA = ".github/daylight/beta.json"
_DAYLIGHT_NO_NEWLINE_FIXTURE = ".github/daylight/fixtures/daylight-update-feed.json"
_NO_NEWLINE_SENTINEL = "\n\\ No newline at end of file"
_AUTOMATION_PATCH_LIMIT = 256 * 1024
_BETA_PATCH_LIMIT = 8192
_BETA_LINE_LIMIT = 80
GIT_BLOB = r"[0-9a-f]{40}"


def _blob_sha(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def _complete_pinned_no_newline_fixture(row):
    """Accept only the exact pinned one-line added fixture sentinel form."""
    path = row.get("filename")
    pin = _DAYLIGHT_AUTOMATION.get(_DAYLIGHT_NO_NEWLINE_FIXTURE)
    if (path != _DAYLIGHT_NO_NEWLINE_FIXTURE or pin is None
            or row.get("status") != "added" or row.get("previous_filename") is not None
            or row.get("additions") != 1 or row.get("deletions") != 0
            or row.get("changes", 1) != 1):
        return False
    patch = row.get("patch")
    if (not isinstance(patch, str) or patch.count(_NO_NEWLINE_SENTINEL) != 1
            or not patch.endswith(_NO_NEWLINE_SENTINEL)
            or any(c in patch for c in "\x00\r\v\f\x1c\x1d\x1e\x85\u2028\u2029")):
        return False
    lines = patch[:-len(_NO_NEWLINE_SENTINEL)].split("\n")
    if len(lines) != 2 or lines[0] != "@@ -0,0 +1 @@" or not lines[1].startswith("+"):
        return False
    data = lines[1][1:].encode()
    return _blob_sha(data) == pin[4]


def _complete_automation_row(row):
    if type(row) is dict and row.get("filename") == _DAYLIGHT_NO_NEWLINE_FIXTURE:
        return _complete_pinned_no_newline_fixture(row)
    return _complete(row, scan=False, product=True)


def _complete_change_rows(changes):
    if type(changes) is not list or not changes:
        return None
    seen = set()
    for row in changes:
        path = type(row) is dict and row.get("filename")
        if (type(path) is not str or path in seen or row.get("previous_filename") is not None
                or row.get("status") not in ("modified", "added")
                or not _complete_automation_row(row)):
            return None
        seen.add(path)
    return seen


def automation_shape(changes):
    """Select the audit policy by path shape before bounded patch recovery.

    This is only receipt-policy selection. It does not make incomplete,
    truncated or oversized data eligible for a machine plan.
    """
    if type(changes) is not list or not changes:
        return None
    seen = set()
    rows = {}
    for row in changes:
        path = type(row) is dict and row.get("filename")
        if (type(path) is not str or path in seen or row.get("previous_filename") is not None
                or row.get("status") not in ("modified", "added")):
            return None
        seen.add(path)
        rows[path] = row
    if len(changes) == 1 and seen == {_DAYLIGHT_BETA} and rows[_DAYLIGHT_BETA]["status"] == "modified":
        return "beta-update"
    if seen == set(_DAYLIGHT_AUTOMATION) and len(changes) == len(_DAYLIGHT_AUTOMATION) and all(
            row["status"] == _DAYLIGHT_AUTOMATION[row["filename"]][0] for row in changes):
        return "migration"
    return None


def automation_protocol(changes):
    """Nominate only the pinned migration or a standalone Beta lock update.

    The result never approves the change. The protected controller must still
    bind the same paths to immutable Git trees and successful CI evidence.
    """
    shape = automation_shape(changes)
    if shape is None or _complete_change_rows(changes) is None:
        return None
    if shape == "beta-update":
        row = changes[0]
        if (row["additions"] + row["deletions"] <= _BETA_LINE_LIMIT
                and len(row["patch"].encode()) <= _BETA_PATCH_LIMIT):
            return "beta-update"
        return None
    if sum(len(row["patch"].encode()) for row in changes) > _AUTOMATION_PATCH_LIMIT:
        return None
    return "migration"


def _tree_entries(tree):
    if type(tree) is not dict or tree.get("truncated") is not False or type(tree.get("tree")) is not list:
        return None
    entries = {}
    for node in tree["tree"]:
        if type(node) is not dict or type(node.get("path")) is not str or node["path"] in entries:
            return None
        entries[node["path"]] = node
    return entries


def _pinned_node(entries, path, mode, blob):
    node = entries.get(path)
    return (type(node) is dict and node.get("type") == "blob" and node.get("mode") == mode
            and mode in ("100644", "100755") and type(node.get("sha")) is str
            and node["sha"] == blob and re.fullmatch(GIT_BLOB, node["sha"]))


def automation_tree_valid(protocol, changes, base_tree, head_tree):
    """Bind a nominated change to exact immutable base/head blobs and modes."""
    if automation_protocol(changes) != protocol:
        return False
    base, head = _tree_entries(base_tree), _tree_entries(head_tree)
    if base is None or head is None:
        return False
    if protocol == "migration":
        for path, (_status, base_mode, base_blob, head_mode, head_blob) in _DAYLIGHT_AUTOMATION.items():
            if base_blob is None:
                if path in base:
                    return False
            elif not _pinned_node(base, path, base_mode, base_blob):
                return False
            if not _pinned_node(head, path, head_mode, head_blob):
                return False
        return True
    if protocol != "beta-update":
        return False
    workflow_pin = _DAYLIGHT_AUTOMATION[DAYLIGHT_TEST_WORKFLOW]
    workflow_mode, workflow_blob = workflow_pin[3], workflow_pin[4]
    for entries in (base, head):
        if not _pinned_node(entries, DAYLIGHT_TEST_WORKFLOW, workflow_mode, workflow_blob):
            return False
    base_beta, head_beta = base.get(_DAYLIGHT_BETA), head.get(_DAYLIGHT_BETA)
    return (type(base_beta) is dict and type(head_beta) is dict
            and base_beta.get("type") == head_beta.get("type") == "blob"
            and base_beta.get("mode") == head_beta.get("mode") == "100644"
            and type(base_beta.get("sha")) is str and type(head_beta.get("sha")) is str
            and re.fullmatch(GIT_BLOB, base_beta["sha"]) and re.fullmatch(GIT_BLOB, head_beta["sha"])
            and base_beta["sha"] != head_beta["sha"])


def automation_pin_literal(base, head, *, run=subprocess.check_output):
    """Render replacement pins for the same reviewed migration path set.

    This is a maintainer helper only. It reads immutable Git revisions and
    never derives trust from the working tree. It rejects renamed, removed,
    unexpected, missing, abbreviated or non-regular-file rows instead of
    widening the migration.
    """
    if not (type(base) is type(head) is str and re.fullmatch(GIT_BLOB, base)
            and re.fullmatch(GIT_BLOB, head) and base != head):
        raise ValueError("Expected distinct full Git commit IDs")
    for revision in (base, head):
        run(["git", "cat-file", "-e", revision + "^{commit}"], stderr=subprocess.DEVNULL)
    merge_base = run(["git", "merge-base", base, head], stderr=subprocess.DEVNULL)
    if type(merge_base) is bytes:
        merge_base = merge_base.decode()
    if merge_base.strip() != base:
        raise ValueError("Daylight pin base is not the exact merge base")
    raw = run(["git", "diff", "--raw", "--no-abbrev", "--no-renames", base, head, "--"],
              stderr=subprocess.DEVNULL)
    if type(raw) is bytes:
        raw = raw.decode()
    rows = {}
    for line in raw.splitlines():
        try:
            meta, path = line.split("\t", 1)
            old_mode, new_mode, old_blob, new_blob, status = meta[1:].split()
        except ValueError as error:
            raise ValueError("Malformed Daylight pin diff row") from error
        if path in rows or path not in _DAYLIGHT_AUTOMATION:
            raise ValueError("Daylight automation path set changed")
        if status == "M":
            row_status = "modified"
        elif status == "A":
            row_status = "added"
        else:
            raise ValueError("Daylight automation migration may only modify or add pinned files")
        if row_status != _DAYLIGHT_AUTOMATION[path][0]:
            raise ValueError("Daylight automation migration file status changed")
        if row_status == "added":
            if old_mode != "000000" or old_blob != "0" * 40:
                raise ValueError("Added Daylight pin has a base object")
            old_mode = old_blob = None
        for mode in (old_mode, new_mode):
            if mode is not None and mode not in ("100644", "100755"):
                raise ValueError("Daylight automation pins accept only regular file modes")
        for blob in (old_blob, new_blob):
            if (blob is not None and (not re.fullmatch(GIT_BLOB, blob) or blob == "0" * 40)):
                raise ValueError("Daylight automation pin is not a full Git blob ID")
        rows[path] = (row_status, old_mode, old_blob, new_mode, new_blob)
    if set(rows) != set(_DAYLIGHT_AUTOMATION) or len(rows) != len(_DAYLIGHT_AUTOMATION):
        raise ValueError("Daylight automation path set changed")
    lines = ["_DAYLIGHT_AUTOMATION = {"]
    for path in _DAYLIGHT_AUTOMATION:
        lines.append(f"    {path!r}: {rows[path]!r},")
    lines.append("}")
    return "\n".join(lines)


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


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "print-automation-pins":
        raise SystemExit("usage: daylight_scope.py print-automation-pins <base-commit> <head-commit>")
    print(automation_pin_literal(sys.argv[2], sys.argv[3]))
