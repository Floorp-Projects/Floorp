# SPDX-License-Identifier: MPL-2.0
"""Plan native checks from the actual merge tree, without API pagination."""
import json
import os
import re
import subprocess

PLATFORM = re.compile(
    r"macos|darwin|app[-_]?shim|web[-_]?app|pwa|windows|win32|native|runtime|"
    r"signing|notari[sz]|profile[-_]token|window-drag|os[-_]api"
)


def event_requires_full_matrix(event_name, release_context=False):
    return bool(release_context) or event_name not in (
        "pull_request", "merge_group", "push"
    )


def plan(paths, full=False, platform_edits=False):
    mac = windows = full or not paths or platform_edits
    for path in paths:
        path = path.lower()
        if path.startswith(("docs/", "i18n/", "_qa/")) or path.endswith(".md"):
            continue
        if path.startswith("native/windows-profile-token/"):
            windows = True
        elif path.startswith(("native/macos-app-shim/", "tools/app-shim/")):
            mac = True
        elif PLATFORM.search(path):
            mac = windows = True
        elif not path.startswith((
            "browser-features/pages-", "browser-features/chrome/common/",
            "browser-features/skin/", "tools/agentic_qa/",
        )):
            # Shared code, build inputs, CI changes and unknown paths.
            mac = windows = True
    native = ["ubuntu-24.04"]
    auth = ["ubuntu-24.04"]
    if windows:
        native.append("windows-latest")
        auth.append("windows-latest")
    if full:
        native.append("ubuntu-24.04-arm")
    return dict(mac=mac, full=full, native=native, auth=auth)


def platform_lines_changed(base, cwd=None):
    # UI files can contain platform branches without naming the OS in the path.
    # A diff error also selects the native jobs.
    return subprocess.run([
        "git", "diff", "--quiet", "--no-renames", "--no-ext-diff",
        "-G", r"[Mm][Aa][Cc](OS|os|Intel)|[Dd]arwin|[Xx][Pp]_(MACOSX|WIN)|"
        r"[Ww]in32|WINNT|[Ii]sMac|[Ii]sWindows|[\"']mac[\"']",
        base, "HEAD", "--", "browser-features/",
    ], cwd=cwd).returncode != 0


def changed_paths(base):
    if not re.fullmatch("[0-9a-f]{40}", base):
        return []
    try:
        raw = subprocess.check_output([
            "git", "diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--",
        ])
    except subprocess.CalledProcessError:
        return []
    # Include both sides of renames and preserve embedded newlines.
    return [os.fsdecode(p) for p in raw.split(b"\0") if p]


if __name__ == "__main__":
    release_context = os.environ.get("RELEASE_CONTEXT") == "true"
    full = event_requires_full_matrix(
        os.environ["GITHUB_EVENT_NAME"], release_context
    )
    base = os.environ["BASE_SHA"]
    paths = [] if full else changed_paths(base)
    result = plan(paths, full, bool(paths) and platform_lines_changed(base))
    print(result)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        for key, value in result.items():
            print(f"{key}={json.dumps(value)}", file=output)
