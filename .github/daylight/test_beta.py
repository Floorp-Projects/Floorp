# SPDX-License-Identifier: MPL-2.0
import json
import os
from pathlib import Path
import subprocess
import shutil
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
            tree=base_tree, version=self.current["version"], display_version=self.current["display"])}))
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

    def test_adapter_cannot_use_a_different_beta_or_dirty_source(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / ".github").mkdir()
        path = root / ".github/runtime-upstream.json"
        expected = dict(repository=beta.MOZILLA, tracking_ref="refs/heads/beta",
                        commit=self.current["commit"], tree=self.current["tree"],
                        version=self.current["version"], display_version=self.current["display"])
        def write(data):
            path.write_text(json.dumps(dict(schema_version=1, upstream=data)))
        with patch.object(beta, "git", return_value="") as diff:
            write(expected)
            beta.verify_checkout(root, self.current)
            for key in expected:
                with self.subTest(key=key), self.assertRaisesRegex(ValueError, "approved Beta"):
                    write(dict(expected, **{key: "wrong"}))
                    beta.verify_checkout(root, self.current)
            write(expected)
            diff.return_value = "browser/config/version.txt"
            with self.assertRaisesRegex(ValueError, "sources changed"):
                beta.verify_checkout(root, self.current)
            path.write_text('{"upstream":{}, "upstream":{}}')
            with self.assertRaisesRegex(ValueError, "duplicate"):
                beta.verify_checkout(root, self.current)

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


WORKFLOW = Path(__file__).resolve().parents[1] / "workflows/daylight-beta.yml"
GIT = shutil.which("git") or "/usr/bin/git"
BRANCH = "bot/daylight-beta-164"
CREATE_STEP = "Create draft review PR"
REF = "refs/heads/" + BRANCH


def workflow_script(name):
    lines = WORKFLOW.read_text().splitlines()
    marker = "      - name: " + name
    at = [n for n, line in enumerate(lines) if line == marker]
    if len(at) != 1:
        raise AssertionError("ambiguous workflow step " + name)
    i = at[0] + 1
    while i < len(lines) and lines[i] != "        run: |":
        if lines[i].startswith("        run: "):
            return lines[i][len("        run: "):] + "\n"
        if lines[i].startswith("      -") or (lines[i] and not lines[i].startswith("        ")):
            raise AssertionError("workflow step drifted before run block " + name)
        i += 1
    if i == len(lines):
        raise AssertionError("missing workflow run block " + name)
    body = []
    for line in lines[i + 1:]:
        if line.startswith("          "):
            body.append(line[10:])
        elif not line:
            body.append("")
        else:
            break
    if not any(line.strip() for line in body):
        raise AssertionError("empty workflow run block " + name)
    return "\n".join(body).rstrip() + "\n"


class WorkflowShell(unittest.TestCase):
    """Run exact workflow shell offline; only unavailable production object IDs are fixture-local."""

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("bin", "home", "runner", "tmp"):
            (self.root / name).mkdir()
        self.repo = self.root / "repo"
        self.remote = self.root / "floorp.git"
        self.mozilla = self.root / "mozilla.git"
        self.runtime = self.root / "runtime.git"
        self.log = self.root / "gh-log"
        self.gitlog = self.root / "git-log"
        self.state_path = self.root / "gh-state.json"
        self.envfile = self.root / "github-env"
        self.output = self.root / "github-output"
        self.envfile.touch()
        self.output.touch()
        self.install_stubs()
        self.make_objects()
        self.make_repo()

    def git_env(self):
        return {"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C"}

    def dg(self, repo, *args, check=True, input=None):
        r = subprocess.run([GIT, "-C", str(repo), *args], input=input, text=True,
                           capture_output=True, env=self.git_env())
        if check and r.returncode:
            raise AssertionError("git failed: " + " ".join(args) + "\n" + r.stderr)
        return r.stdout.strip()

    def bare(self, *args):
        return subprocess.check_output([GIT, "--git-dir", str(self.remote), *args],
                                       text=True, env=self.git_env()).strip()

    def show_bytes(self, spec):
        return subprocess.check_output([GIT, "-C", str(self.repo), "show", spec], env=self.git_env())

    def install_stubs(self):
        gitstub = r"""#!/usr/bin/env python3
import json,os,re,subprocess,sys
args=sys.argv[1:]
safe=[re.sub(r'(extraheader=).*',r'\1<redacted>',x) for x in args]
with open(os.environ['GIT_LOG'],'a') as f: f.write(json.dumps(safe)+'\n')
joined=' '.join(args)
fail=os.environ.get('GIT_FAIL','')
if fail and fail in joined:
 print('forced git transport failure',file=sys.stderr); sys.exit(1)
mode=os.environ.get('LS_REMOTE_MODE','')
if mode and 'ls-remote' in args:
 if mode=='empty0': sys.exit(0)
 if mode=='junk2': print('junk'); sys.exit(2)
 print('unknown ls-remote mode',file=sys.stderr); sys.exit(1)
if 'push' in args: print('remote: create-pull-request hint',file=sys.stderr)
if 'push' in args and os.environ.get('RACE_BRANCH'):
 b=os.environ['RACE_BRANCH']; ref='refs/heads/'+b
 r=subprocess.run([REAL_GIT,'--git-dir',os.environ['REMOTE'],'rev-parse','--verify',ref],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 if r.returncode:
  sha=os.environ.get('RACE_HEAD') or subprocess.check_output([REAL_GIT,'rev-parse','HEAD'],text=True).strip()
  subprocess.check_call([REAL_GIT,'push','-q',os.environ['REMOTE'],sha+':'+ref],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
mp={'https://github.com/mozilla-firefox/firefox.git':os.environ['MOZILLA_REMOTE'],
 'https://github.com/Floorp-Projects/Floorp-Runtime.git':os.environ['RUNTIME_REMOTE']}
args=[mp.get(x,x) for x in args]
if any(x.startswith(('https://','http://','ssh://','git@')) for x in args):
 print('network transport forbidden in offline test',file=sys.stderr); sys.exit(7)
os.execv(REAL_GIT,['git']+args)
""".replace("REAL_GIT", repr(GIT))
        ghstub = r'''#!/usr/bin/env python3
import base64,json,os,subprocess,sys
P=os.environ['GH_STATE']; S=json.load(open(P))
with open(os.environ['GH_LOG'],'a') as f: f.write(json.dumps(sys.argv[1:])+'\n')
a=sys.argv[1:]
def save(): json.dump(S,open(P,'w'))
def val(x): return a[a.index(x)+1] if x in a else ''
def die(): sys.exit(1)
joined=' '.join(a)
if S.get('fail') and S['fail'] in joined: die()
for key,out in S.get('out',{}).items():
 if key in joined: print(out); sys.exit(0)
def anc(x,y,repo=None):
 c=['git']+(['--git-dir',repo] if repo else [])+['merge-base','--is-ancestor',x,y]
 return subprocess.run(c,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0
def compare(x,y,repo=None):
 if x==y: return 'identical'
 if anc(x,y,repo): return 'ahead'
 if anc(y,x,repo): return 'behind'
 return 'diverged'
def prs():
 return [p for p in S['prs'] if p.get('_state',p.get('state','open'))==val('--state') and p['base']==val('--base') and p['head']==val('--head')]
if a[:1]==['api']:
 pos=[]; skip=False
 for x in a[1:]:
  if skip: skip=False; continue
  if x in ('--hostname','--jq'): skip=True; continue
  if not x.startswith('-'): pos.append(x)
 path=pos[0] if pos else ''; jq=val('--jq')
 if path.endswith('/branches/main'): print(S['main']); sys.exit(0)
 if path.startswith('repos/mozilla-firefox/firefox/'):
  p=path.split('repos/mozilla-firefox/firefox/',1)[1]; R=os.environ['MOZILLA_REMOTE']
  if p=='git/ref/heads/beta':
   sha=subprocess.check_output(['git','--git-dir',R,'rev-parse','refs/heads/beta'],text=True).strip()
   print(json.dumps({'object':{'type':'commit','sha':sha}})); sys.exit(0)
  if p.startswith('git/commits/'):
   sha=p.rsplit('/',1)[1]
   tree=subprocess.check_output(['git','--git-dir',R,'rev-parse',sha+'^{tree}'],text=True).strip()
   print(json.dumps({'tree':{'sha':tree}})); sys.exit(0)
  if p.startswith('contents/browser/config/'):
   name,ref=p[len('contents/browser/config/'):].split('?ref=',1)
   data=subprocess.check_output(['git','--git-dir',R,'show',ref+':browser/config/'+name])
   print(json.dumps({'content':base64.b64encode(data).decode(),'encoding':'base64'})); sys.exit(0)
  if p.startswith('compare/'):
   x,y=p[len('compare/'):].split('?',1)[0].split('...',1)
   print(json.dumps({'status':compare(x,y,R)})); sys.exit(0)
 if '/compare/' in path:
  x,y=path.split('/compare/',1)[1].split('...',1)
  status=compare(x,y)
  print(status); sys.exit(0)
 die()
if a[:2]==['pr','list']:
 rows=prs(); jq=val('--jq')
 if 'select(.mergedAt == null)' in jq: print(sum(p.get('mergedAt') is None for p in rows)); sys.exit(0)
 if 'length as $n' in jq:
  if len(rows)!=1: print(len(rows)); sys.exit(0)
  p=rows[0]
  if type(p.get('number')) is not int: print(1); sys.exit(0)
  row=[p.get('number',''),str(p.get('state','')).lower(),str(p.get('isDraft')).lower(),
       str(p.get('isCrossRepository',False)).lower(),p.get('headRefOid',''),p.get('owner',''),p.get('repo','Floorp')]
  print('1\t'+'\t'.join(map(str,row))); sys.exit(0)
 die()
if a[:2]==['pr','create']:
 b=val('--head')
 sha=subprocess.check_output(['git','--git-dir',os.environ['REMOTE'],'rev-parse','refs/heads/'+b],text=True).strip()
 body=open(val('--body-file')).read() if '--body-file' in a else ''
 p={'number':len(S['prs'])+1,'state':'open','isDraft':'--draft' in a,'isCrossRepository':False,
    'base':val('--base'),'head':b,'headRefOid':sha,'owner':'Floorp-Projects','repo':'Floorp',
    'mergedAt':None,'body':body,'title':val('--title')}
 S['prs'].append(p); save(); print('created'); sys.exit(0)
die()
'''
        for name, data in (("git", gitstub), ("gh", ghstub)):
            path = self.root / "bin" / name
            path.write_text(data)
            path.chmod(0o755)

    def commit_fixture(self, repo, message):
        self.dg(repo, "add", ".")
        self.dg(repo, "-c", "user.name=fixture", "-c", "user.email=test@example.invalid",
                "commit", "-qm", message)
        return self.dg(repo, "rev-parse", "HEAD"), self.dg(repo, "rev-parse", "HEAD^{tree}")

    def make_objects(self):
        repo = self.root / "objects"
        repo.mkdir()
        self.dg(repo, "init", "-q", "-b", "main")
        config = repo / "browser/config"
        config.mkdir(parents=True)
        def versions(version, display):
            (config / "version.txt").write_text(version + "\n")
            (config / "version_display.txt").write_text(display + "\n")
        versions("163.0", "163.0b5")
        (repo / "shared").write_text("base\n")
        base, base_tree = self.commit_fixture(repo, "base")
        (repo / ".github").mkdir()
        (repo / ".github/control").write_text("Floorp\n")
        (repo / "branding").write_text("Daylight\n")
        (repo / "shared").write_text("runtime\n")
        rev, runtime_tree = self.commit_fixture(repo, "runtime")
        self.dg(repo, "checkout", "-q", base)
        versions("164.0", "164.0b1")
        new, new_tree = self.commit_fixture(repo, "beta")
        candidate = dict(version="164.0", display="164.0b1", commit=new, tree=new_tree)
        with patch.multiple(beta, BASE=base, BASE_TREE=base_tree, REV=rev, TREE=runtime_tree):
            combined = beta.compose(repo, candidate)
        self.fixture = dict(base=base, base_tree=base_tree, rev=rev, runtime_tree=runtime_tree)
        self.baseline = dict(version="163.0", display="163.0b5", commit=base,
                             tree=base_tree, combined=runtime_tree)
        self.candidate = dict(candidate, combined=combined)
        self.candidate_bytes = (json.dumps(self.candidate, indent=2) + "\n").encode()
        for path in (self.remote, self.mozilla, self.runtime):
            self.dg(self.root, "init", "-q", "--bare", str(path))
        self.dg(repo, "push", "-q", str(self.mozilla), base + ":refs/heads/base", new + ":refs/heads/beta")
        self.dg(repo, "push", "-q", str(self.runtime), rev + ":refs/heads/main")

    def patched(self, name, pairs):
        data = Path(__file__).with_name(name).read_text()
        for old, new in pairs:
            if data.count(old) != 1:
                raise AssertionError("fixture constant drifted in " + name)
            data = data.replace(old, new)
        return data

    def make_repo(self):
        self.repo.mkdir()
        self.dg(self.repo, "init", "-q", "-b", "main")
        daylight = self.repo / ".github/daylight"
        daylight.mkdir(parents=True)
        for name in ("beta_pin.py", "check.py"):
            shutil.copy2(Path(__file__).with_name(name), daylight / name)
        f = self.fixture
        (daylight / "beta.py").write_text(self.patched("beta.py", (
            ('BASE = "' + beta.BASE + '"', 'BASE = "' + f["base"] + '"'),
            ('BASE_TREE = "' + beta.BASE_TREE + '"', 'BASE_TREE = "' + f["base_tree"] + '"'),
        )))
        (daylight / "native.py").write_text(self.patched("native.py", (
            ('REV = "' + beta.REV + '"', 'REV = "' + f["rev"] + '"'),
            ('TREE = "' + beta.TREE + '"', 'TREE = "' + f["runtime_tree"] + '"'),
        )))
        (daylight / "beta.json").write_text(json.dumps(self.baseline, indent=2) + "\n")
        self.commit_fixture(self.repo, "main")
        self.main = self.dg(self.repo, "rev-parse", "HEAD")
        self.dg(self.repo, "remote", "add", "origin", str(self.remote))
        self.dg(self.repo, "push", "-q", "origin", "main:refs/heads/main")
        self.save_state({"main": self.main, "prs": [], "runs": [], "fail": ""})

    def state(self):
        return json.loads(self.state_path.read_text())

    def save_state(self, state):
        self.state_path.write_text(json.dumps(state))

    def environment(self, extra=None):
        env = {
            "PATH": str(self.root / "bin") + os.pathsep + "/usr/bin" + os.pathsep + "/bin",
            "HOME": str(self.root / "home"), "RUNNER_TEMP": str(self.root / "runner"),
            "TMPDIR": str(self.root / "tmp"), "GITHUB_ENV": str(self.envfile),
            "GITHUB_OUTPUT": str(self.output), "GITHUB_REPOSITORY": "Floorp-Projects/Floorp",
            "GITHUB_SHA": self.main, "GH_TOKEN": "synthetic-offline-token",
            "DISPLAY_VERSION": "164.0b1", "GH_STATE": str(self.state_path),
            "GH_LOG": str(self.log), "GIT_LOG": str(self.gitlog), "REMOTE": str(self.remote),
            "MOZILLA_REMOTE": str(self.mozilla), "RUNTIME_REMOTE": str(self.runtime),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
        }
        if getattr(self, "pin64", None):
            env["BETA_PIN"] = self.pin64
        if self.envfile.exists():
            for line in self.envfile.read_text().splitlines():
                if "=" in line:
                    key, value = line.split("=", 1)
                    env[key] = value
        env.update(extra or {})
        return env

    def run_step(self, name, extra=None):
        return subprocess.run(["bash", "-c", workflow_script(name)], cwd=self.repo,
                              env=self.environment(extra), text=True, capture_output=True)

    def assert_step(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def reset_job(self):
        self.envfile.write_text("")
        self.output.write_text("")
        if self.dg(self.repo, "rev-parse", "--abbrev-ref", "HEAD") != "main":
            self.dg(self.repo, "switch", "-q", "-f", "main")
        else:
            self.dg(self.repo, "restore", "-q", ".")
        for name in (BRANCH, "scratch"):
            self.dg(self.repo, "branch", "-q", "-D", name, check=False)
        data = self.show_bytes("HEAD:.github/daylight/beta.json")
        (self.repo / ".github/daylight/beta.json").write_bytes(data)

    def start_job(self, prove=True):
        self.reset_job()
        if prove:
            self.assert_step(self.run_step("Observe Mozilla Beta and compose a newer major without executing it"))
            fields = dict(line.split("=", 1) for line in self.output.read_text().splitlines())
            self.assertEqual(fields["display"], "164.0b1")
            self.pin64 = fields["pin"]
            self.assertEqual(beta.base64.b64decode(self.pin64), self.candidate_bytes)
            data = self.show_bytes("HEAD:.github/daylight/beta.json")
            (self.repo / ".github/daylight/beta.json").write_bytes(data)
            self.assert_step(self.run_step("Reproduce and validate the exact handoff"))
        else:
            (self.repo / ".github/daylight/beta.json").write_bytes(self.candidate_bytes)
        self.assert_step(self.run_step("Commit only the Daylight Beta lock"))
        return self.dg(self.repo, "rev-parse", "HEAD")

    def clear_records(self):
        self.log.write_text("")
        self.gitlog.write_text("")

    def gh_calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def git_calls(self):
        if not self.gitlog.exists():
            return []
        return [json.loads(line) for line in self.gitlog.read_text().splitlines()]

    def pushes(self):
        return [call for call in self.git_calls() if "push" in call]

    def valid_commit_shape(self, head):
        self.assertEqual(self.dg(self.repo, "show", "-s", "--format=%P", head).split(), [self.main])
        self.assertEqual(self.dg(self.repo, "diff", "--name-only", "--no-renames", self.main, head),
                         ".github/daylight/beta.json")
        mode = self.dg(self.repo, "ls-tree", head, "--", ".github/daylight/beta.json").split()[0]
        self.assertEqual(mode, "100644")
        data = self.show_bytes(head + ":.github/daylight/beta.json")
        self.assertEqual(data, self.candidate_bytes)
        identity = self.dg(self.repo, "show", "-s", "--format=%an|%ae|%cn|%ce", head)
        self.assertEqual(identity, "github-actions[bot]|41898282+github-actions[bot]@users.noreply.github.com|"
                         "github-actions[bot]|41898282+github-actions[bot]@users.noreply.github.com")

    def install_draft(self, head=None, history=()):
        if head is None:
            head = self.start_job(False)
        self.dg(self.repo, "push", "-q", str(self.remote), head + ":refs/heads/" + BRANCH)
        state = self.state()
        state["prs"] = [{"number": 1, "state": "open", "isDraft": True, "isCrossRepository": False,
                         "base": "main", "head": BRANCH, "headRefOid": head, "owner": "Floorp-Projects",
                         "repo": "Floorp", "mergedAt": None, "body": "",
                         "title": "Daylight: qualify Firefox 164.0b1"}]
        state["runs"] = list(history)
        self.save_state(state)
        self.reset_job()
        self.clear_records()
        return head

    def no_preview(self):
        self.assertFalse(any(c[:1] in (["run"], ["workflow"]) for c in self.gh_calls()))

    def no_remote_mutation(self, refs):
        self.assertEqual(self.bare("for-each-ref", "--format=%(refname) %(objectname)"), refs)
        self.assertEqual(self.pushes(), [])
        self.assertFalse(any(c[:2] == ["pr", "create"] for c in self.gh_calls()))
        self.no_preview()

    def test_first_proposal_end_to_end_offline(self):
        head = self.start_job()
        self.assert_step(self.run_step(CREATE_STEP))
        self.valid_commit_shape(head)
        self.assertEqual(self.bare("rev-parse", REF), head)
        state = self.state()
        self.assertEqual(len(state["prs"]), 1)
        pr = state["prs"][0]
        self.assertTrue(pr["isDraft"])
        self.assertEqual(pr["owner"], "Floorp-Projects")
        self.assertEqual(pr["headRefOid"], head)
        self.assertIn("producer never dispatches checks against this mutable branch", pr["body"])
        self.assertIn("pull_request` workflows require approval by a user with write access", pr["body"])
        self.assertIn("merge_group", pr["body"])
        self.assertIn("Manual `workflow_dispatch` runs are non-qualifying previews only", pr["body"])
        self.assertIn("auto-approve, auto-merge, request signing, or publish", pr["body"])
        self.assertEqual(state["runs"], [])
        creates = [c for c in self.gh_calls() if c[:2] == ["pr", "create"]]
        dispatches = [c for c in self.gh_calls() if c[:2] == ["workflow", "run"]]
        self.assertEqual(len(creates), 1)
        self.assertEqual(dispatches, [])
        self.assertIn("--draft", creates[0])
        pushes = self.pushes()
        self.assertEqual(len(pushes), 1)
        push = pushes[0]
        self.assertIn("--force-with-lease=refs/heads/" + BRANCH + ":", push)
        self.assertIn("HEAD:refs/heads/" + BRANCH, push)
        self.assertIn("--porcelain", push)
        self.assertNotIn("-q", push)
        ls_remote = [c for c in self.git_calls() if "ls-remote" in c]
        self.assertEqual(len(ls_remote), 2)
        self.assertTrue(all("--exit-code" in c for c in ls_remote))

    def test_creation_race_never_adopts_existing_branch(self):
        head = self.start_job()
        tree = self.dg(self.repo, "rev-parse", self.main + "^{tree}")
        other = self.commit_tree(tree, self.main)
        for race in (head, other):
            with self.subTest(same_sha=race == head):
                self.bare("update-ref", "-d", REF)
                self.clear_records()
                result = self.run_step(CREATE_STEP,
                                       {"RACE_BRANCH": BRANCH, "RACE_HEAD": race})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.bare("rev-parse", REF), race)
                if race == head:
                    self.assertIn("[up to date]", result.stdout)
                self.assertEqual(len(self.pushes()), 1)
                self.assertFalse(any(c[:2] == ["pr", "create"] for c in self.gh_calls()))
                self.no_preview()

    def test_branch_probe_failures_stop_before_mutation(self):
        self.start_job()
        refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
        cases = ({"GIT_FAIL": "ls-remote"}, {"LS_REMOTE_MODE": "empty0"}, {"LS_REMOTE_MODE": "junk2"})
        for extra in cases:
            with self.subTest(extra=extra):
                self.clear_records()
                result = self.run_step(CREATE_STEP, extra)
                self.assertNotEqual(result.returncode, 0)
                self.no_remote_mutation(refs)

    def test_malformed_zero_exit_responses_stop_before_mutation(self):
        head = self.start_job()
        refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
        valid_tail = "\topen\ttrue\tfalse\t" + head + "\tFloorp-Projects\tFloorp"
        row = "1\t1" + valid_tail
        bad_open = ["junk", "00", "1\tx" + valid_tail, "0\nEXTRA", row + "\nEXTRA",
                    row + "\rEXTRA", "0\tjunk", row + "\t", row + "\textra",
                    "9223372036854775808"]
        cases = [("--state open", x) for x in bad_open] + [("--state closed", "junk")]
        for key, output in cases:
            with self.subTest(output=output):
                state = self.state()
                state["out"] = {key: output}
                self.save_state(state)
                self.clear_records()
                result = self.run_step(CREATE_STEP)
                self.assertNotEqual(result.returncode, 0)
                self.no_remote_mutation(refs)
                state["out"] = {}
                self.save_state(state)

    def test_interrupted_matching_draft_revalidates_without_mutation(self):
        head = self.install_draft()
        self.start_job()
        self.assert_step(self.run_step(CREATE_STEP))
        state = self.state()
        self.assertEqual(state["runs"], [])
        self.assertEqual(self.bare("rev-parse", REF), head)
        self.assertEqual(self.pushes(), [])
        self.no_preview()

    def test_exact_existing_preview_is_never_duplicated_beyond_first_page(self):
        run = {"workflow": "daylight-os-tests.yml", "ref": BRANCH, "event": "workflow_dispatch"}
        other = [dict(run, headSha=format(i + 1, "040x")) for i in range(100)]
        head = self.install_draft(history=[dict(run, headSha="0" * 40)] + other)
        state = self.state()
        state["runs"][0]["headSha"] = head
        self.save_state(state)
        self.start_job()
        self.assert_step(self.run_step(CREATE_STEP))
        self.assertEqual(len(self.state()["runs"]), 101)
        self.no_preview()
        self.assertEqual(self.pushes(), [])

    def test_existing_draft_metadata_mismatch_does_not_mutate(self):
        head = self.install_draft()
        refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
        base = dict(self.state()["prs"][0])
        variants = [dict(base, isDraft=False), dict(base, owner="fork-owner"),
                    dict(base, isCrossRepository=True), dict(base, repo="fork"),
                    dict(base, _state="open", state="closed"), dict(base, number="1")]
        for pr in variants + [[base, dict(base, number=2)]]:
            with self.subTest(pr=pr if isinstance(pr, dict) else "multiple"):
                state = self.state()
                state["prs"] = [pr] if isinstance(pr, dict) else pr
                self.save_state(state)
                self.start_job(False)
                result = self.run_step(CREATE_STEP)
                self.assertNotEqual(result.returncode, 0)
                self.no_remote_mutation(refs)
                self.assertEqual(self.bare("rev-parse", REF), head)

    def commit_tree(self, tree, parent=None, bad=False):
        name = "bad" if bad else "github-actions[bot]"
        email = "bad@example.invalid" if bad else "41898282+github-actions[bot]@users.noreply.github.com"
        return self.dg(self.repo, "-c", "user.name=" + name, "-c", "user.email=" + email,
                       "commit-tree", tree, *( ["-p", parent] if parent else [] ), input="proposal\n")

    def scratch_commit(self, extra=False, drift=False):
        self.reset_job()
        self.dg(self.repo, "switch", "-q", "-c", "scratch")
        data = self.candidate_bytes.replace(b"164.0b1", b"164.0b2") if drift else self.candidate_bytes
        (self.repo / ".github/daylight/beta.json").write_bytes(data)
        if extra:
            (self.repo / "extra.txt").write_text("extra\n")
        self.dg(self.repo, "add", ".")
        self.dg(self.repo, "-c", "user.name=github-actions[bot]",
                "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                "commit", "-qm", "proposal")
        head = self.dg(self.repo, "rev-parse", "HEAD")
        self.dg(self.repo, "switch", "-q", "main")
        self.dg(self.repo, "branch", "-q", "-D", "scratch")
        return head

    def test_invalid_existing_heads_do_not_mutate(self):
        valid = self.install_draft()
        tree = self.dg(self.repo, "rev-parse", valid + "^{tree}")
        empty = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
        orphan_parent = self.commit_tree(empty)
        variants = {
            "drifted": self.scratch_commit(drift=True),
            "wrong parent": self.commit_tree(tree, orphan_parent),
            "wrong files": self.scratch_commit(extra=True),
            "wrong identity": self.commit_tree(tree, self.main, bad=True),
        }
        for kind, head in variants.items():
            with self.subTest(kind=kind):
                self.dg(self.repo, "push", "-q", "-f", str(self.remote), head + ":refs/heads/" + BRANCH)
                state = self.state()
                state["prs"][0]["headRefOid"] = head
                self.save_state(state)
                self.clear_records()
                refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
                self.start_job(False)
                result = self.run_step(CREATE_STEP)
                self.assertNotEqual(result.returncode, 0, kind)
                self.no_remote_mutation(refs)

    def test_same_sha_orphan_branch_and_closed_unmerged_same_major_do_not_mutate(self):
        for mode in ("orphan", "closed"):
            with self.subTest(mode=mode):
                self.bare("update-ref", "-d", REF)
                state = {"main": self.main, "prs": [], "runs": [], "fail": ""}
                self.save_state(state)
                head = self.start_job(False)
                if mode == "orphan":
                    self.dg(self.repo, "push", "-q", str(self.remote), head + ":refs/heads/" + BRANCH)
                else:
                    state["prs"] = [{"number": 1, "state": "closed", "isDraft": True,
                                     "isCrossRepository": False, "base": "main", "head": BRANCH,
                                     "headRefOid": head, "owner": "Floorp-Projects", "repo": "Floorp",
                                     "mergedAt": None, "body": "", "title": ""}]
                    self.save_state(state)
                self.reset_job()
                self.clear_records()
                refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
                self.start_job(False)
                result = self.run_step(CREATE_STEP)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.no_remote_mutation(refs)

    def test_first_proposal_stops_when_main_moves_or_evidence_fails(self):
        for mode in ("evidence failure", "main moves"):
            with self.subTest(mode=mode):
                self.bare("update-ref", "-d", REF)
                self.save_state({"main": self.main, "prs": [], "runs": [],
                                 "fail": "pr list" if mode == "evidence failure" else ""})
                self.start_job(False)
                if mode == "main moves":
                    tree = self.dg(self.repo, "rev-parse", self.main + "^{tree}")
                    moved = self.commit_tree(tree, self.main)
                    self.dg(self.repo, "push", "-q", str(self.remote), moved + ":refs/heads/main")
                    state = self.state()
                    state["main"] = moved
                    self.save_state(state)
                self.clear_records()
                refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
                result = self.run_step(CREATE_STEP)
                self.assertNotEqual(result.returncode, 0)
                self.no_remote_mutation(refs)
                self.assertNotIn(REF, refs)

    def test_tampered_schema_valid_object_lock_fails_before_commit(self):
        self.reset_job()
        self.assert_step(self.run_step("Observe Mozilla Beta and compose a newer major without executing it"))
        bad = dict(self.candidate, combined=self.fixture["runtime_tree"])
        self.pin64 = beta.base64.b64encode((json.dumps(bad, indent=2) + "\n").encode()).decode()
        data = self.show_bytes("HEAD:.github/daylight/beta.json")
        (self.repo / ".github/daylight/beta.json").write_bytes(data)
        refs = self.bare("for-each-ref", "--format=%(refname) %(objectname)")
        result = self.run_step("Reproduce and validate the exact handoff")
        self.assertNotEqual(result.returncode, 0)
        self.no_remote_mutation(refs)
        self.assertEqual(self.dg(self.repo, "branch", "--list", BRANCH), "")
