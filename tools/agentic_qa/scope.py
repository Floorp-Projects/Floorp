# SPDX-License-Identifier: MPL-2.0
"""Conservative PR admission checks independent of the semantic QA review."""

from pathlib import PurePosixPath
import re

from cases import require


# Entrypoints used by the common/static loaders and full-page UI packages.
# New behavior inside an existing entrypoint still needs the semantic review.
ENTRY = re.compile(
    r"browser-features/(chrome/(common|static)/[^/]+/index\.ts"
    r"|pages-[^/]+/(index\.html|deno\.json)"
    r"|pages-settings/src/app/[^/]+/page\.tsx)"
)


def _prose(change: dict) -> bool:
    name = change.get("filename")
    patch = change.get("patch")
    count = change.get("changes")
    if (change.get("status") not in ("modified", "added") or change.get("previous_filename")
            or not isinstance(name, str) or not re.fullmatch(r"README\.md|docs/(?:[\w-]+/)*[\w-]+\.md", name)
            or not isinstance(patch, str) or not patch.startswith("@@ ")
            or type(count) is not int or not 0 < count <= 100):
        return False
    # GitHub can omit or truncate a patch. A path alone never grants exemption.
    changed = 0
    # Plain HTTPS links in the repository README, outside executable docs.
    link = re.compile(r"https://[A-Za-z0-9.-]+(?:/[A-Za-z0-9._/-]*)?")
    for line in patch.splitlines():
        if line.startswith((" ", "@@ ")):
            continue
        if name == "README.md" and len(line) <= 241 and "https://" in line:
            line = link.sub("URL", line).replace(": URL", " URL")
        if (not line.startswith(("+", "-"))
                or not re.fullmatch(r"[\w .,'!?()#、。，！？「」-]{0,240}", line[1:])
                or (line[1:].strip() and not any(c.isalpha() for c in line[1:]))):
            return False
        changed += 1
    return changed == count


def _preserves_sequence(before: dict, after: dict) -> bool:
    # Additional checks may be interleaved. Moving the tab operation before
    # the sidebar action, for example, would no longer test their interaction.
    remaining = iter(after["steps"])
    return all(step in remaining for step in before["steps"])


def assess(changes: list[dict], items: list[dict], old: list[dict]) -> tuple[bool, str]:
    current = {item["key"]: item for item in items}
    previous = {item["key"]: item for item in old}
    for key, case in previous.items():
        if not case["required"]:
            continue
        new = current.get(key)
        require(new and new["required"] and set(new["targets"]) >= set(case["targets"])
                and set(new["modes"]) >= set(case["modes"])
                and new["automation"] == case["automation"]
                and new.get("fixture") == case.get("fixture")
                and new["expect"].items() >= case["expect"].items()
                and _preserves_sequence(case, new)
                and (case["automation"] == "auto" or new["observation"] == case["observation"]),
                f"Required case removed or weakened: {key}")

    additions = {
        PurePosixPath(case["source"]).parent.parent
        for key, case in current.items()
        if key not in previous and case["required"] and set(case["modes"]) == {"pr", "stable"}
    }
    for change in changes:
        name = change.get("filename")
        if ((change.get("status") in ("added", "copied") or (
                change.get("status") == "renamed" and not ENTRY.fullmatch(change.get("previous_filename", ""))))
                and isinstance(name, str)
                and ENTRY.fullmatch(name)):
            require(PurePosixPath(name).parent in additions,
                    "A new feature entrypoint needs a new mandatory local PR and Stable case")

    specs = {item["spec"] for item in items}
    if changes and current == previous and all(
        _prose(change) and change["filename"] not in specs for change in changes
    ):
        return False, "Complete patches contain only prose in documentation outside case specifications."
    return True, "Product behavior, case coverage or the full impact of this change needs review."
