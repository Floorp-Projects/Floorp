# SPDX-License-Identifier: MPL-2.0
"""Compose Firefox Beta with the reviewed Floorp Runtime delta, without moving HEAD."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from beta_pin import PIN, validate
from check import require
from native import REV, TREE

MOZILLA = "mozilla-firefox/firefox"
RUNTIME = "Floorp-Projects/Floorp-Runtime"
BASE = "d16cf53fe0e6733c8d21820ab3c2c8eb59acf8df"
BASE_TREE = "93ad59cc6ee72eabc944470864fa980ba9c1e73d"


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()


def fetch(repo, remote, project, *commits):
    git(repo, "remote", "add", remote, f"https://github.com/{project}.git")
    git(repo, "fetch", "--no-tags", "--depth=1", "--filter=blob:none", remote, *commits)


def verify_versions(repo, tree, pin):
    for name, key in (("version", "version"), ("version_display", "display")):
        value = git(repo, "show", f"{tree}:browser/config/{name}.txt")
        require(value == pin[key], "Gecko version mismatch")


def compose(repo, pin):
    require(git(repo, "rev-parse", REV + "^{tree}") == TREE, "Unexpected Runtime tree")
    require(git(repo, "rev-parse", BASE + "^{tree}") == BASE_TREE, "Unexpected Mozilla base")
    require(git(repo, "rev-parse", pin["commit"] + "^{tree}") == pin["tree"], "Wrong Beta tree")
    tree = git(repo, "merge-tree", "--write-tree", "--merge-base=" + BASE, REV, pin["commit"])
    require(git(repo, "ls-tree", tree, ".github", ".gitmodules") ==
            git(repo, "ls-tree", REV, ".github", ".gitmodules"), "Runtime infrastructure changed")
    verify_versions(repo, tree, pin)
    return tree


def runtime_metadata(repo, pin):
    path = repo / ".github/runtime-upstream.json"
    metadata = json.loads(path.read_bytes())
    old = metadata["upstream"]
    require(old["repository"] == MOZILLA and old["tracking_ref"] == "refs/heads/beta"
            and old["commit"] == BASE and old["tree"] == BASE_TREE, "Unexpected Runtime base")
    if pin["commit"] != BASE:
        old.update(version=pin["version"], display_version=pin["display"],
                   commit=pin["commit"], tree=pin["tree"], previous_commit=BASE)
        path.write_text(json.dumps(metadata, indent=2) + "\n")


def apply(repo):
    require(git(repo, "rev-parse", "HEAD") == REV and not git(repo, "status", "--porcelain"),
            "Expected disposable clean Runtime")
    if PIN["commit"] == BASE:
        require(PIN["tree"] == BASE_TREE and PIN["combined"] == TREE, "Wrong baseline")
    else:
        fetch(repo, "mozilla-beta", MOZILLA, BASE, PIN["commit"])
        tree = compose(repo, PIN)
        require(tree == PIN["combined"], "Unreviewed merged tree")
        git(repo, "read-tree", "-m", "-u", REV, tree)
    require(git(repo, "write-tree") == PIN["combined"], "Wrong checkout")
    verify_versions(repo, PIN["combined"], PIN)
    runtime_metadata(repo, PIN)


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{MOZILLA}/{path}"]))


def snapshot(commit):
    tree = api("git/commits/" + commit)["tree"]["sha"]

    def version(name):
        item = api(f"contents/browser/config/{name}.txt?ref={commit}")
        return base64.b64decode(item["content"]).decode("ascii").strip()
    return dict(version=version("version"), display=version("version_display"), commit=commit, tree=tree)


def observe():
    return snapshot(api("git/ref/heads/beta")["object"]["sha"])


def due(candidate, current):
    validate(dict(candidate, combined=TREE))
    major = int(candidate["version"].split(".")[0])
    old = int(current["version"].split(".")[0])
    require(major >= old, "Beta regression")
    return major > old


def combined_tree(candidate):
    with tempfile.TemporaryDirectory() as repo:
        git(repo, "init", "-q")
        fetch(repo, "floorp", RUNTIME, REV)
        fetch(repo, "mozilla-beta", MOZILLA, BASE, candidate["commit"])
        return compose(repo, candidate)


def verify_proposal(previous):
    if previous == "bootstrap":
        require(PIN["commit"] == BASE and PIN["tree"] == BASE_TREE
                and PIN["combined"] == TREE, "Unexpected initial Beta lock")
        require(PIN == dict(snapshot(BASE), combined=TREE), "Wrong initial Beta identity")
        return
    current = validate(json.loads(Path(previous).read_bytes()))
    if current == PIN:
        return
    require(due(PIN, current), "Only upgrade Gecko major versions")
    tip = api("git/ref/heads/beta")["object"]["sha"]
    if tip != PIN["commit"]:
        diff = api(f"compare/{PIN['commit']}...{tip}?per_page=1")
        require(diff["status"] == "ahead", "Snapshot is not on the Beta train")
    require(combined_tree(PIN) == PIN["combined"], "Wrong proposed tree")


def proposal():
    candidate = observe()
    print("Reviewed:", PIN["display"], "Mozilla:", candidate["display"])
    if not due(candidate, PIN):
        return
    candidate["combined"] = combined_tree(candidate)
    validate(candidate)
    data = (json.dumps(candidate, indent=2) + "\n").encode()
    Path(__file__).with_name("beta.json").write_bytes(data)
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print("pin=" + base64.b64encode(data).decode(), file=out)
            print("display=" + candidate["display"], file=out)


if __name__ == "__main__":
    if sys.argv[1:] == ["propose"]:
        proposal()
    elif len(sys.argv) == 3 and sys.argv[1] == "verify":
        verify_proposal(sys.argv[2])
    elif sys.argv[1:] == ["apply"]:
        apply(Path.cwd())
    else:
        raise SystemExit("Expected propose, verify PREVIOUS or apply")
