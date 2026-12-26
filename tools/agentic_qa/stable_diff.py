# SPDX-License-Identifier: MPL-2.0
"""Recover the whole Stable path inventory when GitHub Compare caps the file list."""

import json
import os
import re
import subprocess

from cases import require
from contract import digest

API_LIMIT = 300
MAX_PATHS = 3000
MAX_EXCERPTS = 112
PRODUCT = ("browser-features/", "bridge/", "libs/", "native/", "static/", "i18n/", "floorp-runtime.lock.json")


def comparison_digest(base, head, rows):
    return digest({"base": base, "head": head, "diff": rows})


def _git(*args):
    # The plan job has the protected branch's history. Do not fetch anything,
    # check out the old release, inherit an API token or run diff helpers.
    try:
        return subprocess.check_output(
            ["git", "--no-replace-objects", "--literal-pathspecs", *args],
            stderr=subprocess.DEVNULL, timeout=5, env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1"},
        )
    except (OSError, subprocess.SubprocessError):
        raise ValueError("Cannot verify Stable history against the protected checkout") from None


def _tree(revision):
    listing = _git("ls-tree", "-rlz", revision)
    require(listing.endswith(b"\0"), "Incomplete Stable tree")
    files = {}
    for line in listing[:-1].decode().split("\0"):
        meta, path = line.split("\t", 1)
        mode, kind, oid, size = meta.split()
        require(path and path not in files and re.fullmatch("[a-f0-9]{40}", oid),
                "Invalid Stable tree entry")
        files[path] = (mode, kind, oid, int(size) if size.isdecimal() else None)
    return files


def _excerpt(base, head, path, nodes):
    if any(mode not in ("100644", "100755") or kind != "blob" or size is None or size > 256 * 1024
           for mode, kind, _, size in nodes):
        return ""
    patch = _git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
                 "--unified=0", base, head, "--", path)
    # The first hunk is a hint, never a claim of complete source coverage.
    _, sep, body = patch.partition(b"\n@@ ")
    if not sep:
        return ""
    excerpt = "@@ " + body[:420].decode(errors="replace")
    while len(json.dumps(excerpt, ensure_ascii=False).encode()) > 460:
        excerpt = excerpt[:len(excerpt) * 3 // 4]
    return excerpt


def _matches(entry, old, new, changed):
    name = entry["filename"]
    if name not in changed:
        return False
    status = entry["status"]
    if status == "renamed":
        prior = entry.get("previous_filename")
        return name in new and prior in old and prior in changed and prior != name
    if status in ("added", "copied"):
        return name in new and name not in old
    if status == "removed":
        return name in old and name not in new
    return status in ("modified", "changed") and name in old and name in new


def complete(base, head, page):
    require(len(page) == API_LIMIT and all(re.fullmatch("[a-f0-9]{40}", rev) for rev in (base, head))
            and base != head and _git("rev-parse", "HEAD").strip() == head.encode(),
            "Expected a capped comparison of the current Stable checkout")
    _git("merge-base", "--is-ancestor", base, head)
    old, new = _tree(base), _tree(head)
    changed = {path for path in old.keys() | new.keys() if old.get(path) != new.get(path)}
    require(API_LIMIT <= len(changed) <= MAX_PATHS, "Stable comparison outside the path budget")
    shown = {f["filename"] for f in page}
    require(len(shown) == API_LIMIT and all(_matches(f, old, new, changed) for f in page),
            "GitHub and the Stable trees disagree")
    rows = [
        {"path": path, "status": "removed" if path not in new else "added" if path not in old else "modified"}
        for path in sorted(changed)
    ]
    # Keep all paths, including deletions, renamed sources and mode changes.
    # Prefer application code for the bounded excerpts. An incomplete review
    # must stop planning, even when the path inventory itself is complete.
    prioritized = sorted(rows, key=lambda r: (not r["path"].startswith(PRODUCT), r["status"] == "removed"))
    for row in prioritized[:MAX_EXCERPTS]:
        name = row["path"]
        text = _excerpt(base, head, name, [tree[name] for tree in (old, new) if name in tree])
        if text:
            row["patch"] = text
    return {"diff": rows, "comparison": {
        "base": base, "head": head, "paths": len(rows), "digest": comparison_digest(base, head, rows),
        "excerpts": sum("patch" in row for row in rows),
        "limits": ("All changed paths, with renames shown as removals and additions. "
                   "All patches are excerpts. No patch means no source excerpt. "
                   "Flag any uncertainty about impact, missing context or uncovered behavior."),
    }}


def validate(context, base, head):
    info = context.get("comparison", {})
    rows = context["diff"]
    require(info.get("base") == base and info.get("head") == head
            and API_LIMIT <= len(rows) == info.get("paths") <= MAX_PATHS
            and len(rows) == len({row["path"] for row in rows})
            and info.get("excerpts") == sum("patch" in row for row in rows)
            and info.get("digest") == comparison_digest(base, head, rows),
            "Incomplete or changed Stable comparison")


def complete_patches(base, head, rows):
    """Replace missing or shortened small-comparison inputs using both pinned trees."""
    require(all(re.fullmatch("[a-f0-9]{40}", rev) for rev in (base, head))
            and base != head and _git("rev-parse", "HEAD").strip() == head.encode(),
            "Unexpected Stable revision")
    _git("merge-base", "--is-ancestor", base, head)
    old, new = _tree(base), _tree(head)
    changed = {path for path in old.keys() | new.keys() if old.get(path) != new.get(path)}
    names = {r[k] for r in rows for k in ("path", "previous_filename") if k in r}
    require(names == changed, "Incomplete Stable path inventory")
    budget = 1024 * 1024
    for row in rows:
        paths = [row[k] for k in ("previous_filename", "path") if k in row]
        if row["incomplete"]:
            for path in paths:
                for tree in (old, new):
                    if path in tree:
                        mode, kind, _, size = tree[path]
                        require(mode in ("100644", "100755") and kind == "blob" and size <= 256 * 1024,
                                "Unsupported Stable source")
            patch = _git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
                         "--unified=3", base, head, "--", *paths)
            require(b"\n@@ " in patch and b"\nBinary files " not in patch, "Missing Stable source patch")
            row.update(patch=patch.decode(), incomplete=False)
        require(isinstance(row.get("patch"), str) and row["patch"].strip(), "Missing Stable patch text")
        budget -= len(row["patch"].encode())
        require(budget >= 0, "Stable patches exceed review budget")
