# SPDX-License-Identifier: MPL-2.0
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import beta
import beta_pin


class Beta(unittest.TestCase):
    def setUp(self):
        self.current = dict(version="163.0", display="163.0b5", commit="a"*40,
                            tree="b"*40, combined="c"*40)
        self.next = dict(version="164.0", display="164.0b1", commit="d"*40, tree="e"*40)

    def test_lock_schema_is_strict_data(self):
        valid = dict(self.current)
        self.assertIs(beta_pin.validate(valid), valid)
        for change in (dict(version=164), dict(display=None), dict(commit=True),
                       dict(tree="0"*40), dict(combined="0"*40), dict(extra="x")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                beta_pin.validate(self.current | change)
        raw = json.dumps(self.current)
        self.assertEqual(beta_pin.parse(raw), self.current)
        duplicate = raw.replace('"version": "163.0"', '"version": "162.0", "version": "163.0"', 1)
        with self.assertRaisesRegex(ValueError, "duplicate"):
            beta_pin.parse(duplicate)

    def test_train_accepts_only_a_newer_major(self):
        self.assertTrue(beta.due(self.next, self.current))
        self.assertFalse(beta.due(dict(self.next, version="163.0", display="163.0b7"), self.current))
        with self.assertRaisesRegex(ValueError, "regression"):
            beta.due(dict(self.next, version="162.0", display="162.0b1"), self.current)
        for change in (dict(display="164.0"), dict(display="164.0a1"),
                       dict(display="164.0b0"), dict(display="163.0b7"),
                       dict(commit="beta"), dict(tree="0"*40), dict(path="stable")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                beta.due(self.next | change, self.current)

    def test_immutable_observation(self):
        def api(path):
            if path == "git/ref/heads/beta":
                return {"object": {"type": "commit", "sha": "d"*40}}
            if path == "git/commits/" + "d"*40:
                return {"tree": {"sha": "e"*40}}
            self.assertTrue(path.endswith("?ref=" + "d"*40))
            value = b"164.0b1" if "display" in path else b"164.0"
            return {"content": (beta.base64.b64encode(value) + b"\n").decode("ascii"), "encoding": "base64"}
        with patch.object(beta, "api", side_effect=api):
            self.assertEqual(beta.observe(), self.next)

    def test_git_objects_are_read_without_credentials(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, GH_TOKEN="synthetic"):
            with patch.object(beta.subprocess, "check_output", return_value="") as check:
                beta.git(directory, "status", "--porcelain")
            args, kwargs = check.call_args
            for key in ("GH_TOKEN", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"):
                self.assertIs(key in kwargs["env"], False, key)
            self.assertEqual(kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
            self.assertEqual(kwargs["env"]["GIT_CONFIG_GLOBAL"], os.devnull)
            self.assertIn("-c", args[0])
            self.assertIn("credential.helper=", args[0])
            self.assertIn("http.https://github.com/.extraheader=", args[0])

    def test_fetch_deduplicates_exact_commits(self):
        with patch.object(beta, "git") as git:
            beta.fetch("repo", "remote", "project", "a"*40, "a"*40, "b"*40)
        fetches = [call.args for call in git.call_args_list if call.args[1:2] == ("fetch",)]
        self.assertEqual(len(fetches), 2)
        self.assertEqual(fetches[0][-1], "a"*40)
        self.assertEqual(fetches[1][-1], "b"*40)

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
        (root / "shared").write_text("base\n")
        base, base_tree = commit("old")
        (root / ".github").mkdir()
        (root / ".github/control").write_text("Floorp")
        (root / "branding").write_text("Daylight")
        (root / "shared").write_text("runtime\n")
        metadata = root / ".github/runtime-upstream.json"
        metadata.write_text(json.dumps({"schema_version": 1, "upstream": dict(
            repository=beta.MOZILLA, tracking_ref="refs/heads/beta", commit=base,
            tree=base_tree)}))
        rev, tree = commit("runtime")
        git("checkout", "-q", base)
        version(self.next)
        (root / "shared").write_text("beta\n")
        new, new_tree = commit("beta")
        (root / ".github").mkdir(exist_ok=True)
        (root / ".github/control").write_text("unexpected")
        foreign, foreign_tree = commit("foreign")
        git("checkout", "-q", rev)
        with patch.multiple(beta, BASE=base, BASE_TREE=base_tree, REV=rev, TREE=tree):
            candidate = dict(self.next, commit=new, tree=new_tree)
            with self.assertRaises(subprocess.CalledProcessError):
                beta.compose(root, candidate)
            git("checkout", "-q", "-f", base)
            version(self.next)
            git("add", "browser/config")
            git("-c", "user.name=fixture", "-c", "user.email=test@example.org", "commit", "-qm", "clean beta")
            clean_new, clean_tree = git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")
            git("checkout", "-q", rev)
            candidate = dict(self.next, commit=clean_new, tree=clean_tree)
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
            self.assertEqual(json.loads(metadata.read_bytes())["upstream"]["commit"], clean_new)
            self.assertEqual(json.loads(metadata.read_bytes())["upstream"]["version"], "164.0")
            self.assertEqual(git("write-tree"), combined)
            self.assertEqual(git("rev-parse", "HEAD"), rev)
            self.assertEqual((root / "branding").read_text(), "Daylight")
            self.assertEqual((root / "browser/config/version.txt").read_text().strip(), "164.0")
            git("read-tree", "--reset", "-u", tree)
            baseline = dict(self.current, commit=base, tree=base_tree, combined=tree)
            with patch.object(beta, "PIN", baseline):
                beta.apply(root)
            self.assertEqual(git("write-tree"), tree)
            self.assertEqual(json.loads(metadata.read_bytes())["upstream"]["commit"], base)

    def test_no_proposal_for_same_major(self):
        with patch.object(beta, "observe", return_value=dict(self.next, version="163.0", display="163.0b9")), \
                patch.object(beta, "PIN", self.current), patch.object(beta, "fetch") as fetch, \
                patch.object(Path, "write_bytes") as write:
            beta.proposal()
            fetch.assert_not_called()
            write.assert_not_called()

    def test_downgrade_is_rejected_before_composition_or_write(self):
        downgraded = dict(self.next, version="162.0", display="162.0b9")
        with patch.object(beta, "observe", return_value=downgraded), \
                patch.object(beta, "PIN", self.current), patch.object(beta, "combined_tree") as compose, \
                patch.object(Path, "write_bytes") as write, self.assertRaisesRegex(ValueError, "regression"):
            beta.proposal()
        compose.assert_not_called()
        write.assert_not_called()

    def test_review_rejects_same_major_and_downgrade_before_network(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "previous.json"
        path.write_text(json.dumps(self.current))
        for candidate in (dict(self.current, commit="d"*40, tree="e"*40, combined="f"*40),
                          dict(self.current, version="162.0", display="162.0b9")):
            with self.subTest(candidate=candidate), patch.object(beta, "PIN", candidate), \
                    patch.object(beta, "api") as api, self.assertRaises(ValueError):
                beta.verify_proposal(path)
            api.assert_not_called()

    def test_review_accepts_an_unchanged_lock_before_network_or_composition(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "previous.json"
        path.write_text(json.dumps(self.current))
        with patch.object(beta, "PIN", self.current), patch.object(beta, "api") as api, \
                patch.object(beta, "combined_tree") as compose:
            beta.verify_proposal(path)
        api.assert_not_called()
        compose.assert_not_called()

    def test_bootstrap_baseline_identity(self):
        baseline = dict(version="163.0", display="163.0b5", commit=beta.BASE, tree=beta.BASE_TREE)
        pin = dict(baseline, combined=beta.TREE)
        with patch.object(beta, "PIN", pin), patch.object(beta, "snapshot", return_value=baseline) as snap, \
                patch.object(beta, "combined_tree", return_value=beta.TREE) as compose:
            beta.verify_proposal("bootstrap")
        snap.assert_called_once_with(beta.BASE)
        compose.assert_called_once_with(baseline)
        changed = dict(pin, combined="f"*40)
        with patch.object(beta, "PIN", changed), self.assertRaises(ValueError):
            beta.verify_proposal("bootstrap")

    def test_review(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "previous.json"
        path.write_text(json.dumps(self.current))
        candidate = dict(self.next, combined="f"*40)
        with patch.object(beta, "PIN", candidate), patch.object(beta, "api") as api, \
                patch.object(beta, "combined_tree", return_value=candidate["combined"]) as compose:
            tip = {"object": {"type": "commit", "sha": "1"*40}}
            api.side_effect = [tip, {"status": "diverged"}]
            with self.assertRaises(ValueError):
                beta.verify_proposal(path)
            compose.assert_not_called()
            api.side_effect = [tip, {"status": "ahead"}]
            beta.verify_proposal(path)
            compose.return_value = "2"*40
            api.side_effect = [{"object": {"type": "commit", "sha": candidate["commit"]}}]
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
