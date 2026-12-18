# SPDX-License-Identifier: MPL-2.0
import base64
import hashlib
import unittest

import design_context as context


HEAD, TREE = "a"*40, "b"*40
ROOT = "browser-features/chrome/common/workspaces/"
SOURCE = ROOT + "utils/backup-layout.ts"
TEST = ROOT + "test/workspacesBackupLayout.test.ts"
SPEC = ROOT + "README.md"


class Context(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls, self.blobs = [], {}
        self.nodes = []
        self.tree = dict(sha=TREE, truncated=False, tree=self.nodes)
        self.commit = dict(sha=HEAD, tree=dict(sha=TREE))

    def add(self, path, raw, mode="100644"):
        sha = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
        self.nodes.append(dict(path=path, type="blob", mode=mode, sha=sha, size=len(raw)))
        self.blobs["git/blobs/" + sha] = dict(sha=sha, size=len(raw), encoding="base64",
                                               content=base64.b64encode(raw).decode())

    async def get(self, endpoint):
        self.calls.append(endpoint)
        if endpoint == "git/commits/" + HEAD:
            return self.commit
        if endpoint == "git/trees/" + TREE + "?recursive=1":
            return self.tree
        return self.blobs[endpoint]

    async def test_implementation_and_test_only_changes_get_both_sides(self):
        self.add(SOURCE, b"export function captureLayout() {}")
        self.add(TEST, b"// existing layout coverage")
        self.add(SPEC, "バックアップ".encode())
        self.add("browser-features/chrome/common/tab-stacks/index.ts", b"unrelated")
        existing = {ROOT + "_qa/cases.yaml": "tracked"}
        for changed in (TEST, SOURCE):
            enriched = await context.enrich(self.get, [dict(filename=changed)], existing, HEAD)
            self.assertEqual(set(enriched), set(existing) | {SOURCE, TEST, SPEC})
            self.assertEqual(enriched[SPEC], "バックアップ")
            self.assertEqual(existing, {ROOT + "_qa/cases.yaml": "tracked"})
            self.assertEqual(self.calls[:2], ["git/commits/" + HEAD, "git/trees/" + TREE + "?recursive=1"])

    async def test_safe_adjacent_imports_first_stable_order_and_limits(self):
        for n in range(15):
            self.add(ROOT + f"utils/helper{n}.ts", str(n).encode())
        self.add(ROOT + "utils/oversized.ts", b"x"*(context.MAX_FILE_BYTES+1))
        changes = [dict(filename=TEST, patch='+import { x } from "../utils/helper9.ts"')]
        first = await context.enrich(self.get, changes, {}, HEAD)
        self.assertEqual(next(iter(first)), ROOT + "utils/helper9.ts")
        self.assertEqual(len(first), 8)
        self.assertEqual(len(self.calls), 10)
        self.nodes.reverse()
        self.assertEqual(list(first), list(await context.enrich(self.get, changes, {}, HEAD)))

    async def test_no_links_private_material_or_controllable_api_targets(self):
        for path in ("private.ts", "secret.py", "credentials.json", "../leak.ts", "x?ref=main.ts",
                     "keys/token.ts", "vendor/other.js", "test/fixtures/credential.ts"):
            self.add(ROOT + path, b"excluded")
        self.add(ROOT + "linked.ts", b"../../other", "120000")
        self.add(ROOT + "binary.ts", b"abc\0")
        self.add(ROOT + "config.ts", b'password = "synthetic"')
        self.assertEqual(await context.enrich(self.get, [dict(filename=TEST)], {}, HEAD), {})
        self.assertEqual(len(self.calls), 4)
        self.calls.clear()
        with self.assertRaises(ValueError):
            await context.enrich(self.get, [dict(filename=TEST)], {}, "../main")
        self.assertEqual(self.calls, [])

    async def test_reject_incomplete_or_changed_sources(self):
        self.add(SOURCE, b"test")
        for data, key, wrong in (
            (self.commit, "sha", TREE), (self.tree, "truncated", True), (self.tree, "sha", HEAD),
            (self.nodes[0], "sha", "../../other"), (next(iter(self.blobs.values())), "content", "ZmFrZQ=="),
        ):
            original = data[key]
            data[key] = wrong
            with self.subTest(key=key), self.assertRaises(ValueError):
                await context.enrich(self.get, [dict(filename=TEST)], {}, HEAD)
            data[key] = original
        self.nodes *= 2
        with self.assertRaises(ValueError):
            await context.enrich(self.get, [dict(filename=TEST)], {}, HEAD)

    async def test_no_truncation_or_duplicate_reads(self):
        for n in range(4):
            self.add(ROOT + f"utils/backup{n}.ts", b"x"*context.MAX_FILE_BYTES)
        existing = {ROOT + "utils/backup0.ts": "existing"}
        out = await context.enrich(self.get, [dict(filename=SOURCE)], existing, HEAD)
        self.assertEqual(len(out), 3)
        self.assertEqual(out[ROOT + "utils/backup0.ts"], "existing")
        self.assertEqual(sum(len(v.encode()) for k,v in out.items() if k not in existing), context.MAX_BYTES)
