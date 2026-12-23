# SPDX-License-Identifier: MPL-2.0
import base64
import hashlib
import unittest

import design_context as context


class MatrixSpecs(unittest.TestCase):
    def test_only_single_line_paths(self):
        for invalid in ("", "# empty", "[]", "{}", ">", "|", "*alias", '"unfinished'):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                list(context.matrix_specs("spec: " + invalid))
        self.assertEqual(list(context.matrix_specs("spec: ui#one.ts # source")), ["ui#one.ts"])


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

    async def test_complete_offline_sources_exceed_normal_neighbour_budget(self):
        rows = []
        for name in ("design.py", "test_design.py", "README.md"):
            path = "tools/agentic_qa/" + name
            self.add(path, b"x"*52000)
            rows.append(dict(filename=path, status="modified", additions=1, deletions=1,
                             patch="@@ -1 +1 @@\n-old\n+new"))
        result = await context.enrich(self.get, rows, {}, HEAD)
        self.assertEqual(result, {row["filename"]: "x"*52000 for row in rows})

    async def test_changed_ui_source_budget(self):
        name = "browser-features/chrome/common/tab-stacks/index.ts"
        neighbour = name.replace("index", "helper")
        self.add(name, b"x"*51319)
        self.add(neighbour, b"y"*51319)
        result = await context.enrich(self.get, [dict(filename=name)], {}, HEAD)
        self.assertEqual(set(result), {name})
        self.assertEqual(len(result[name]), 51319)

    async def test_changed_sources_before_optional_neighbours(self):
        names = [ROOT + f"utils/part{n}.ts" for n in range(context.MAX_FILES)]
        for name in [*names, SPEC, TEST]:
            self.add(name, b"coverage")
        found = await context.enrich(self.get, [dict(filename=n) for n in names], {}, HEAD)
        self.assertEqual(set(found), set(names))
        self.assertEqual(len(self.calls), 2 + context.MAX_FILES)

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

    async def test_unchanged_import_in_verified_changed_file_outranks_neighbours(self):
        panel = "browser-features/chrome/common/panel-sidebar/"
        data = panel + "data/data.ts"
        defaults = panel + "utils/default-prerf.ts"
        change = dict(filename=data, patch="@@ -27 +27 @@\n-return true;\n+return defaultEnabled;")
        self.add(data, b'import {\n  defaultEnabled,\n} from "../utils/default-prerf.js";\nreturn defaultEnabled;')
        self.add(defaults, b"export const defaultEnabled = true;")
        self.add(panel + "test/data.test.ts", b"// keep tests")
        self.add(panel + "README.md", b"keep docs")
        for i in range(16):
            self.add(panel + f"data/dataHelper{i}.ts", str(i).encode())
        existing = {panel + "_qa/cases.yaml": "tracked", panel + "test/other.test.ts": "existing"}
        result = await context.enrich(self.get, [change], existing, HEAD)
        self.assertEqual(result[defaults], "export const defaultEnabled = true;")
        self.assertEqual(result[panel + "test/data.test.ts"], "// keep tests")
        self.assertEqual(result[panel + "README.md"], "keep docs")
        self.assertTrue(existing.items() <= result.items())
        self.assertEqual(len(result), len(existing) + context.MAX_FILES)
        self.assertEqual(len(self.calls), context.MAX_FILES + 2)
        self.nodes.reverse()
        self.assertEqual(list(result), list(await context.enrich(self.get, [change], existing, HEAD)))

    async def test_existing_changed_source_requires_head_hash_for_import_ranking(self):
        source = 'import { implementation } from "../other/implementation";'
        implementation = ROOT + "other/implementation.ts"
        self.add(SOURCE, source.encode())
        self.add(implementation, b"export const implementation = 1;")
        for text, expected in ((source, True), (source.replace("{", "["), False)):
            self.calls.clear()
            result = await context.enrich(self.get, [dict(filename=SOURCE)], {SOURCE: text}, HEAD)
            self.assertEqual(result[SOURCE], text)
            self.assertEqual(implementation in result, expected)
            self.assertEqual(len(self.calls), 2 + int(expected))

    async def test_crlf_preserves_blob_bytes_but_lone_control_cannot_promote(self):
        source = b'import "../other/library.js";\r\n'
        library = ROOT + "other/library.ts"
        self.add(SOURCE, source)
        self.add(library, b"export const a = true;\r\n")
        self.add(ROOT + "utils/blocked.ts", b'import "../other/hidden.js";\r')
        self.add(ROOT + "other/hidden.ts", b"hidden")
        changes = [dict(filename=SOURCE), dict(filename=ROOT + "utils/blocked.ts")]
        result = await context.enrich(self.get, changes, {}, HEAD)
        self.assertEqual(result, {SOURCE: source.decode(), library: "export const a = true;\r\n"})

    async def test_imports_are_bounded_to_safe_direct_feature_blobs(self):
        self.add(SOURCE, b"""
            import "../other/helper.js";
            import "../other/helper.js";
            import "../other/secret.js";
            import "../other/link.js";
            import "../other/huge.js";
            import "../../panel-sidebar/utils/external.js";
        """)
        helper = ROOT + "other/helper.ts"
        self.add(helper, b'import "./transitive.js";')
        self.add(ROOT + "other/transitive.ts", b"unrelated")
        self.add(ROOT + "other/secret.ts", b"excluded")
        self.add(ROOT + "other/link.ts", b"../helper", "120000")
        self.add(ROOT + "other/huge.ts", b"x"*(context.MAX_FILE_BYTES + 1))
        self.add("browser-features/chrome/common/panel-sidebar/utils/external.ts", b"excluded")
        result = await context.enrich(self.get, [dict(filename=SOURCE)], {}, HEAD)
        self.assertEqual(set(result), {SOURCE, helper})
        self.assertEqual(len(self.calls), 4)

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
