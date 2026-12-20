# SPDX-License-Identifier: MPL-2.0
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import beta


class Beta(unittest.TestCase):
    def setUp(self):
        self.current = dict(version="163.0", display="163.0b5", commit="a"*40,
                            tree="b"*40, combined="c"*40)
        self.next = dict(version="164.0", display="164.0b1", commit="d"*40, tree="e"*40)

    def test_train(self):
        self.assertTrue(beta.due(self.next, self.current))
        self.assertFalse(beta.due(dict(self.next, version="163.0", display="163.0b7"), self.current))
        for change in (dict(version="162.0", display="162.0b1"), dict(display="164.0"),
                       dict(display="164.0a1"), dict(display="164.0b0"), dict(display="163.0b7"),
                       dict(commit="beta"), dict(tree="0"*40), dict(path="stable")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                beta.due(self.next | change, self.current)

    def test_immutable_observation(self):
        def api(path):
            if path == "git/ref/heads/beta":
                return {"object": {"sha": "d"*40}}
            if path == "git/commits/" + "d"*40:
                return {"tree": {"sha": "e"*40}}
            self.assertTrue(path.endswith("?ref=" + "d"*40))
            value = b"164.0b1" if "display" in path else b"164.0"
            return {"content": beta.base64.b64encode(value)}
        with patch.object(beta, "api", side_effect=api):
            self.assertEqual(beta.observe(), self.next)

    def test_composition_and_checkout(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        def git(*args):
            return beta.git(root, *args)
        def commit(name):
            git("add", ".")
            git("-c", "user.name=fixture", "-c", "user.email=test@example.org", "commit", "-qm", name)
            return git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")
        def version(pin):
            for file, key in (("version", "version"), ("version_display", "display")):
                (root / "browser/config" / (file+".txt")).write_text(pin[key]+"\n")
        git("init", "-q")
        (root / "browser/config").mkdir(parents=True)
        version(self.current)
        base, base_tree = commit("old")
        (root / ".github").mkdir()
        (root / ".github/control").write_text("Floorp")
        (root / "branding").write_text("Daylight")
        metadata = root / ".github/runtime-upstream.json"
        metadata.write_text(json.dumps({"upstream": dict(repository=beta.MOZILLA,
            tracking_ref="refs/heads/beta", commit=base, tree=base_tree)}))
        rev, tree = commit("runtime")
        git("checkout", "-q", base)
        version(self.next)
        new, new_tree = commit("beta")
        (root / ".github").mkdir(exist_ok=True)
        (root / ".github/control").write_text("unexpected")
        foreign, foreign_tree = commit("foreign")
        git("checkout", "-q", rev)
        with patch.multiple(beta, BASE=base, BASE_TREE=base_tree, REV=rev, TREE=tree):
            candidate = dict(self.next, commit=new, tree=new_tree)
            combined = beta.compose(root, candidate)
            for change in (dict(commit=foreign, tree=foreign_tree), dict(tree=tree), dict(display="164.0b2")):
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    beta.compose(root, candidate | change)
            with patch.object(beta, "fetch"), patch.object(beta, "PIN", dict(candidate, combined=tree)):
                with self.assertRaises(ValueError):
                    beta.apply(root)
                self.assertEqual(git("write-tree"), tree)
            with patch.object(beta, "fetch"), patch.object(beta, "PIN", dict(candidate, combined=combined)):
                beta.apply(root)
            self.assertEqual(json.loads(metadata.read_bytes())["upstream"]["commit"], new)
            self.assertEqual(json.loads(metadata.read_bytes())["upstream"]["version"], "164.0")
            self.assertEqual(git("write-tree"), combined)
            self.assertEqual(git("rev-parse", "HEAD"), rev)
            self.assertEqual((root / "branding").read_text(), "Daylight")
            self.assertEqual((root / "browser/config/version.txt").read_text().strip(), "164.0")

    def test_no_proposal_for_same_major(self):
        with patch.object(beta, "observe", return_value=dict(self.next, version="163.0", display="163.0b9")), \
                patch.object(beta, "PIN", self.current), patch.object(beta, "fetch") as fetch, \
                patch.object(Path, "write_bytes") as write:
            beta.proposal()
            fetch.assert_not_called()
            write.assert_not_called()

    def test_review(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "previous.json"
        path.write_text(json.dumps(self.current))
        candidate = dict(self.next, combined="f"*40)
        with patch.object(beta, "PIN", candidate), patch.object(beta, "api") as api, \
                patch.object(beta, "combined_tree", return_value=candidate["combined"]) as compose:
            tip = {"object": {"sha": "1"*40}}
            api.side_effect = [tip, {"status": "diverged"}]
            with self.assertRaises(ValueError):
                beta.verify_proposal(path)
            compose.assert_not_called()
            api.side_effect = [tip, {"status": "ahead"}]
            beta.verify_proposal(path)
            compose.return_value = "2"*40
            api.side_effect = [{"object": {"sha": candidate["commit"]}}]
            with self.assertRaises(ValueError):
                beta.verify_proposal(path)

    def test_proposal_only_changes_lock(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        output = root / "output"
        with patch.object(beta, "observe", return_value=self.next.copy()), \
                patch.object(beta, "PIN", self.current), patch.object(beta, "__file__", str(root / "beta.py")), \
                patch.dict(os.environ, GITHUB_OUTPUT=str(output)), \
                patch.object(beta, "combined_tree", return_value="f"*40):
            beta.proposal()
        expected = dict(self.next, combined="f"*40)
        self.assertEqual(json.loads((root / "beta.json").read_bytes()), expected)
        fields = dict(line.split("=", 1) for line in output.read_text().splitlines())
        self.assertEqual(json.loads(beta.base64.b64decode(fields["pin"])), expected)
        self.assertEqual(fields["display"], expected["display"])
        self.assertEqual(sorted(p.name for p in root.iterdir()), ["beta.json", "output"])
