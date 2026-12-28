# SPDX-License-Identifier: MPL-2.0
"""Compose Firefox Beta with the reviewed Floorp Runtime delta, without moving HEAD."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from beta_pin import PIN, parse, unique_object, validate
from check import require
from native import REV, TREE

MOZILLA = "mozilla-firefox/firefox"
RUNTIME = "Floorp-Projects/Floorp-Runtime"
BASE = "d16cf53fe0e6733c8d21820ab3c2c8eb59acf8df"
BASE_TREE = "93ad59cc6ee72eabc944470864fa980ba9c1e73d"
HEX40 = re.compile(r"[0-9a-f]{40}")


def git(repo, *args):
    env = dict(os.environ)
    for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
                "GIT_ASKPASS", "SSH_ASKPASS", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"):
        env.pop(key, None)
    env.update(GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.check_output(
        [
            "git", "-c", "credential.helper=", "-c", "http.https://github.com/.extraheader=",
            "-C", str(repo), *args,
        ],
        text=True, env=env,
    ).strip()


def fetch(repo, remote, project, *commits):
    git(repo, "remote", "add", remote, f"https://github.com/{project}.git")
    for commit in dict.fromkeys(commits):
        require(HEX40.fullmatch(commit), "Invalid source commit")
        git(repo, "fetch", "--no-tags", "--depth=1", "--filter=blob:none", remote, commit)


def verify_versions(repo, tree, pin):
    for name, key in (("version", "version"), ("version_display", "display")):
        value = git(repo, "show", f"{tree}:browser/config/{name}.txt")
        require(value == pin[key], "Gecko version mismatch")


def synthetic_commit(repo, tree, parent, label):
    return git(
        repo,
        "-c", "user.name=Daylight composition",
        "-c", "user.email=daylight-compose@example.invalid",
        "commit-tree", tree, "-p", parent, "-m", label,
    )


def compose(repo, pin):
    validate(dict(pin, combined=pin.get("combined", TREE)))
    require(git(repo, "rev-parse", REV + "^{tree}") == TREE, "Unexpected Runtime tree")
    require(git(repo, "rev-parse", BASE + "^{tree}") == BASE_TREE, "Unexpected Mozilla base")
    require(git(repo, "rev-parse", pin["commit"] + "^{tree}") == pin["tree"], "Wrong Beta tree")
    runtime_seed = synthetic_commit(repo, TREE, BASE, "Floorp Runtime delta")
    beta_seed = synthetic_commit(repo, pin["tree"], BASE, "Firefox Beta snapshot")
    require(git(repo, "merge-base", runtime_seed, beta_seed) == BASE, "Unexpected composition base")
    tree = git(repo, "merge-tree", "--write-tree", runtime_seed, beta_seed)
    require(HEX40.fullmatch(tree), "Invalid composed tree")
    require(git(repo, "ls-tree", tree, ".github", ".gitmodules") ==
            git(repo, "ls-tree", REV, ".github", ".gitmodules"), "Runtime infrastructure changed")
    verify_versions(repo, tree, pin)
    return tree


def runtime_metadata(repo, pin):
    path = repo / ".github/runtime-upstream.json"
    metadata = json.loads(path.read_bytes(), object_pairs_hook=unique_object)
    require(metadata.get("schema_version") == 1, "Unexpected Runtime metadata schema")
    old = metadata["upstream"]
    require(old["repository"] == MOZILLA and old["tracking_ref"] == "refs/heads/beta"
            and old["commit"] == BASE and old["tree"] == BASE_TREE, "Unexpected Runtime base")
    if pin["commit"] != BASE:
        old.update(version=pin["version"], display_version=pin["display"],
                   commit=pin["commit"], tree=pin["tree"], previous_commit=BASE)
        path.write_text(json.dumps(metadata, indent=2) + "\n")


def verify_checkout(repo, pin):
    """Re-read the file consumed by Runtime's channel identity adapter."""
    metadata = json.loads((repo / ".github/runtime-upstream.json").read_bytes(),
                          object_pairs_hook=unique_object)
    upstream = metadata["upstream"]
    expected = dict(repository=MOZILLA, tracking_ref="refs/heads/beta",
                    commit=pin["commit"], tree=pin["tree"],
                    version=pin["version"], display_version=pin["display"])
    require(type(metadata.get("schema_version")) is int and metadata["schema_version"] == 1
            and all(upstream.get(k) == v for k, v in expected.items()),
            "Runtime metadata does not match approved Beta")
    # The generated upstream metadata is the only allowed unstaged tracked edit.
    require(not git(repo, "diff", "--name-only", "--", ".", ":(exclude).github/runtime-upstream.json"),
            "Runtime sources changed after composition")


def apply(repo):
    require(git(repo, "rev-parse", "HEAD") == REV and not git(repo, "status", "--porcelain"),
            "Expected disposable clean Runtime")
    if PIN["commit"] == BASE:
        require(PIN["tree"] == BASE_TREE and PIN["combined"] == TREE, "Wrong baseline")
    else:
        fetch(repo, "mozilla-beta", MOZILLA, BASE, PIN["commit"])
        tree = compose(repo, PIN)
        require(tree == PIN["combined"], "Unreviewed merged tree")
        git(repo, "read-tree", "--reset", "-u", tree)
    require(git(repo, "write-tree") == PIN["combined"], "Wrong checkout")
    verify_versions(repo, PIN["combined"], PIN)
    runtime_metadata(repo, PIN)
    verify_checkout(repo, PIN)


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", "--hostname", "github.com", f"repos/{MOZILLA}/{path}"]))


def commit_sha(value):
    require(isinstance(value, dict) and value.get("type") == "commit"
            and HEX40.fullmatch(value.get("sha", "")), "Unexpected Beta ref")
    return value["sha"]


def snapshot(commit):
    require(HEX40.fullmatch(commit), "Invalid Beta commit")
    tree = api("git/commits/" + commit)["tree"]["sha"]
    require(HEX40.fullmatch(tree), "Invalid Beta tree")

    def version(name):
        item = api(f"contents/browser/config/{name}.txt?ref={commit}")
        require(item.get("encoding") == "base64", "Unexpected version encoding")
        encoded = re.sub(r"\s+", "", item["content"])
        return base64.b64decode(encoded, validate=True).decode("ascii").strip()
    return dict(version=version("version"), display=version("version_display"), commit=commit, tree=tree)


def observe():
    return snapshot(commit_sha(api("git/ref/heads/beta")["object"]))


def due(candidate, current):
    validate(dict(candidate, combined=current.get("combined", TREE)))
    validate(current)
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
        baseline = snapshot(BASE)
        require(PIN == dict(baseline, combined=TREE), "Wrong initial Beta identity")
        require(combined_tree(baseline) == TREE, "Wrong initial combined tree")
        return
    current = parse(Path(previous).read_bytes())
    if current == PIN:
        return
    require(due(PIN, current), "Only upgrade Gecko major versions")
    tip = commit_sha(api("git/ref/heads/beta")["object"])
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
