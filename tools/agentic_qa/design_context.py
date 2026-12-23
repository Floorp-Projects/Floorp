# SPDX-License-Identifier: MPL-2.0
"""Attach bounded public HEAD context to Mira's existing matrix and specifications.

This is supplementary evidence, never a replacement for the complete diff.
Only literal commit, tree and blob IDs reach the repository-scoped GitHub API.
No checkout, import resolution on disk, model-provided paths or execution.
"""
import base64
import hashlib
import heapq
import posixpath
import re


MAX_FILES = 8
MAX_FILE_BYTES = 48 * 1024
MAX_CHANGED_UI_BYTES = 64 * 1024
MAX_BYTES = 96 * 1024
_PATH = re.compile(r"(?:browser-features|bridge|libs|tools|native|static)/(?:[A-Za-z0-9_@-][A-Za-z0-9_.@-]*/)*"
                   r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:[cm]?[jt]sx?|py|rs|css|md|mdx|html|cpp|h)")
_PRIVATE = re.compile(r"credential|secret|private|password|passwd|token|keychain|signing|authkey|node_modules|"
                      r"(?:^|/)(?:vendor|generated|fixtures?|_dist|_qa|@types|profiles?)/", re.I)
_SENSITIVE = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|"
                        r"\b(?:password|api[_-]?key|secret|authorization|token)\b['\"]?\s*[:=]\s*['\"]\S+", re.I)
_RELATIVE = re.compile(r"""(?:from\s+|import\s*\(?\s*)['"](\.{1,2}/[a-zA-Z0-9_./-]{1,180})['"]""")
_ALIASES = {".js": (".ts", ".tsx"), ".jsx": (".tsx",), ".mjs": (".mts",),
            ".cjs": (".cts",), "": (".ts", ".tsx", ".js", ".jsx")}


def matrix_specs(text):
    """Decode single-line spec paths, preserving quoted whitespace and hashes."""
    import yaml

    for raw in re.findall(r"(?m)^[ \t]*spec:[ \t]*([^\r\n]*)", text):
        try:
            node = yaml.compose(raw, Loader=yaml.SafeLoader)
        except (yaml.YAMLError, RecursionError) as error:
            raise ValueError("Invalid matrix specification") from error
        if (not isinstance(node, yaml.ScalarNode) or node.tag != "tag:yaml.org,2002:str"
                or not node.value or node.style in ("|", ">")):
            raise ValueError("Expected a single-line specification path")
        yield node.value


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


def _candidate(path, nodes, limit=MAX_FILE_BYTES):
    item = nodes.get(path, {})
    return (_eligible(path) and item.get("type") == "blob" and item.get("mode") == "100644"
            and type(item.get("size")) is int and 0 < item["size"] <= limit)


def _matches(raw, node):
    return (len(raw) == node["size"]
            and hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest() == node["sha"])


def _binary(raw):
    # Hash and account for the original bytes. Permit CR only as part of CRLF.
    return re.search(rb"[\x00-\x08\x0b-\x1f\x7f]", raw.replace(b"\r\n", b"\n"))


def _imports(path, text):
    # TypeScript modules often spell the emitted .js name in the import.
    # Resolve only literal candidates in this feature's pinned tree.
    for rel in _RELATIVE.findall(text[:65536]):
        target = posixpath.normpath(posixpath.join(posixpath.dirname(path), rel))
        stem, ext = posixpath.splitext(target)
        for name in (target, *(stem + suffix for suffix in _ALIASES.get(ext, ()))):
            if _eligible(name) and _area(name) == _area(path):
                yield name


def _inventory(changes, files, nodes, verified):
    # Rank direct relative imports, tests and their source counterparts ahead
    # of nearby files. Interleave roles so one layer cannot consume all slots.
    changed = {row["filename"] for row in changes if _eligible(row.get("filename"))}
    def limit(path):
        if path in changed and path.startswith("browser-features/chrome/common/"):
            return MAX_CHANGED_UI_BYTES
        return MAX_FILE_BYTES

    anchors = {}
    for row in changes:
        for path in (row.get("filename"), row.get("previous_filename")):
            if not _eligible(path):
                continue
            patch = row.get("patch") or ""
            imports = set(_imports(path, patch))
            anchors.setdefault(_area(path), []).append((path, _kind(path), _words(path), imports))
    ranked = {"source": [], "test": [], "spec": []}
    for path in nodes:
        if path in files or not _candidate(path, nodes, limit(path)) or _area(path) not in anchors:
            continue
        kind, words = _kind(path), _words(path)
        weights = []
        for anchor, role, tokens, imports in anchors[_area(path)]:
            same_folder = posixpath.dirname(anchor) == posixpath.dirname(path)
            common = len(tokens & words)
            if path == anchor:
                priority = 0
            elif path in imports:
                priority = 1
            elif words and words == tokens:
                priority = 2
            elif common:
                priority = 3
            elif kind == "spec" and posixpath.basename(path).lower() not in {
                    "readme.md", "design.md", "specification.md", "spec.md"}:
                continue
            elif kind == "spec" or kind != role or same_folder:
                priority = 4
            else:
                continue
            weights.append((priority, -common, not same_folder, path))
        if weights:
            ranked[kind].append(min(weights))
    # After a changed blob is verified, promote unchanged imports even when
    # their folder was outside the original neighbourhood. Never recurse into
    # dependencies or spend another read on a previously considered path.
    seen = set(files)

    def promote(path):
        text = verified.get(path)
        if not text or not _candidate(path, nodes, limit(path)) or len(text) > limit(path) or _SENSITIVE.search(text):
            return
        # An existing tracked spec may itself be the changed implementation.
        # It can inform ranking only when its full bytes match the HEAD blob.
        raw = text.encode()
        if not _matches(raw, nodes[path]) or _binary(raw):
            return
        for name in set(_imports(path, text)):
            if name not in seen and _candidate(name, nodes):
                heapq.heappush(ranked[_kind(name)], (1, 0, True, name))

    for bucket in ranked.values():
        heapq.heapify(bucket)
    for path in changed.intersection(files):
        promote(path)
    # Prioritize changed files in every role before spending a bounded read
    # on a neighbour. Stay lazy so verified imports can still be promoted.
    while any(ranked.values()):
        direct = any(bucket and bucket[0][0] == 0 for bucket in ranked.values())
        for bucket in ranked.values():
            if direct and bucket and bucket[0][0] != 0:
                continue
            while bucket:
                path = heapq.heappop(bucket)[-1]
                if path not in seen:
                    seen.add(path)
                    yield path
                    if path in changed:
                        promote(path)
                    break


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
    from daylight_scope import offline_only
    offline = offline_only(changes)
    if offline:
        # Only the bounded, complete tool sources. No neighbours or candidate imports.
        paths = [row["filename"] for row in changes]
        if not all(_candidate(p, nodes, MAX_CHANGED_UI_BYTES) for p in paths):
            raise ValueError("Incomplete offline QA source inventory")
    else:
        paths = _inventory(changes, files, nodes, result)
    available, reads = (len(paths) * MAX_CHANGED_UI_BYTES if offline else MAX_BYTES), 0
    for path in paths:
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
                or len(blob["content"]) > 2 * MAX_CHANGED_UI_BYTES):
            raise ValueError("Invalid design context metadata")
        raw = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
        if not _matches(raw, node):
            raise ValueError("Changed design context blob")
        if _binary(raw):
            continue
        text = raw.decode("utf-8")
        if not _SENSITIVE.search(text):
            result[path] = text
    return result
