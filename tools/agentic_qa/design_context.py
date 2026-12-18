# SPDX-License-Identifier: MPL-2.0
"""Attach bounded public HEAD context to Mira's existing matrix and specifications.

This is supplementary evidence, never a replacement for the complete diff.
Only literal commit, tree and blob IDs reach the repository-scoped GitHub API.
No checkout, import resolution on disk, model-provided paths or execution.
"""
import base64
import hashlib
import posixpath
import re


MAX_FILES = 8
MAX_FILE_BYTES = 48 * 1024
MAX_BYTES = 96 * 1024
_PATH = re.compile(r"(?:browser-features|bridge|libs|tools|native|static)/(?:[A-Za-z0-9_@-][A-Za-z0-9_.@-]*/)*"
                   r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:[cm]?[jt]sx?|py|rs|css|md|mdx|html|cpp|h)")
_PRIVATE = re.compile(r"credential|secret|private|password|passwd|token|keychain|signing|authkey|node_modules|"
                      r"(?:^|/)(?:vendor|generated|fixtures?|_dist|_qa|@types|profiles?)/", re.I)
_SENSITIVE = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|"
                        r"\b(?:password|api[_-]?key|secret|authorization|token)\b['\"]?\s*[:=]\s*['\"]\S+", re.I)
_RELATIVE = re.compile(r"""(?:from\s+|import\s*\(?\s*)['"](\.{1,2}/[a-zA-Z0-9_./-]{1,180})['"]""")


def _oid(value):
    if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{40}", value):
        raise ValueError("Invalid design context object")
    return value


def _area(path):
    components = path.split("/")
    if path.startswith(("browser-features/chrome/common/", "browser-features/chrome/static/")):
        return tuple(components[:4])
    if path.startswith("browser-features/pages-") and components[2:4] in (["src", "app"], ["test", "app"]):
        return components[1], *components[4:5]
    if path.startswith(("browser-features/modules/modules/", "browser-features/modules/test/")):
        return components[1], components[3]
    return tuple(components[:2])


def _kind(path):
    if path.endswith((".md", ".mdx")):
        return "spec"
    if "/test/" in path or "/tests/" in path or ".test." in path or "/test_" in path:
        return "test"
    return "source"


def _words(path):
    name = posixpath.basename(path).split(".")[0]
    split = re.sub(r"([a-z])([A-Z])", r"\1 \2", name)
    return set(re.findall("[a-z0-9]+", split.lower())) - {"test", "tests", "index", "mod"}


def _eligible(path):
    return isinstance(path, str) and len(path) <= 260 and _PATH.fullmatch(path) and not _PRIVATE.search(path)


def _inventory(changes, files, nodes):
    # Rank direct relative imports, tests and their source counterparts ahead
    # of nearby files. Interleave roles so one layer cannot consume all slots.
    anchors = {}
    for row in changes:
        for path in (row.get("filename"), row.get("previous_filename")):
            if not _eligible(path):
                continue
            patch = row.get("patch") or ""
            imports = {posixpath.normpath(posixpath.join(posixpath.dirname(path), rel))
                       for rel in _RELATIVE.findall(patch[:65536])}
            anchors.setdefault(_area(path), []).append((path, _kind(path), _words(path), imports))
    ranked = {"source": [], "test": [], "spec": []}
    for path, item in nodes.items():
        if (path in files or not _eligible(path) or _area(path) not in anchors or item.get("type") != "blob"
                or item.get("mode") != "100644" or type(item.get("size")) is not int
                or not 0 < item["size"] <= MAX_FILE_BYTES):
            continue
        kind, words = _kind(path), _words(path)
        weights = []
        for anchor, role, tokens, imports in anchors[_area(path)]:
            same_folder = posixpath.dirname(anchor) == posixpath.dirname(path)
            common = len(tokens & words)
            if path == anchor:
                priority = 0
            elif path in imports or words and words == tokens:
                priority = 1
            elif common:
                priority = 2
            elif kind == "spec" and posixpath.basename(path).lower() not in {
                    "readme.md", "design.md", "specification.md", "spec.md"}:
                continue
            elif kind == "spec" or kind != role or same_folder:
                priority = 3
            else:
                continue
            weights.append((priority, -common, not same_folder, path))
        if weights:
            ranked[kind].append(min(weights))
    for bucket in ranked.values():
        bucket.sort()
    for i in range(max(map(len, ranked.values()))):
        for bucket in ranked.values():
            if i < len(bucket):
                yield bucket[i][-1]


async def enrich(get, changes, files, head):
    """Return a new path -> UTF-8 text mapping for both isolated design roles."""
    if not isinstance(changes, list) or not 0 < len(changes) <= 300:
        raise ValueError("Invalid design context inventory")
    commit = await get("git/commits/" + _oid(head))
    if commit["sha"] != head:
        raise ValueError("Unexpected design context revision")
    tree_id = _oid(commit["tree"]["sha"])
    tree = await get(f"git/trees/{tree_id}?recursive=1")
    if tree["truncated"] is not False or tree["sha"] != tree_id or len(tree["tree"]) > 50000:
        raise ValueError("Incomplete design context tree")
    nodes = {row["path"]: row for row in tree["tree"]}
    if len(nodes) != len(tree["tree"]):
        raise ValueError("Ambiguous design context tree")
    result = dict(files)
    available, reads = MAX_BYTES, 0
    for path in _inventory(changes, files, nodes):
        node = nodes[path]
        if reads == MAX_FILES:
            break
        if node["size"] > available:
            continue
        reads += 1
        available -= node["size"]
        sha = _oid(node["sha"])
        blob = await get("git/blobs/" + sha)
        if (blob["sha"] != sha or blob["encoding"] != "base64" or blob["size"] != node["size"]
                or len(blob["content"]) > 2 * MAX_FILE_BYTES):
            raise ValueError("Invalid design context metadata")
        raw = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
        if len(raw) != node["size"] or hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest() != sha:
            raise ValueError("Changed design context blob")
        if re.search(rb"[\x00-\x08\x0b-\x1f\x7f]", raw):
            continue
        text = raw.decode("utf-8")
        if not _SENSITIVE.search(text):
            result[path] = text
    return result
