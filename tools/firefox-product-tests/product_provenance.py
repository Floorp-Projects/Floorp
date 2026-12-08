"""Verify the assembled product and original tests against the Daily Debug inputs."""
from __future__ import annotations

import argparse
import configparser
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import zipfile

sys.path.insert(0, str(Path(__file__).parent))
import product_cohort as cohort  # noqa: E402

def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def ini(path: Path, section: str) -> dict:
    parser = configparser.RawConfigParser()
    parser.optionxform = str
    if not parser.read(path):
        raise SystemExit(f"missing {path}")
    return dict(parser[section])


def git(repo: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def bind(args) -> int:
    head = git(args.runtime, "rev-parse", "HEAD")
    daily_revision = (args.runtime_support / "runtime-revision.txt").read_text().strip()
    daily_run = (args.runtime_support / "daily-run.txt").read_text().strip()
    release = json.loads((args.runtime_support / "daily-release.json").read_text())
    failures = []
    if head != daily_revision:
        failures.append("Runtime source checkout differs from the Daily Debug test package")

    product_platform = ini(args.product_root / "platform.ini", "Build")
    product_app = ini(args.product_root / "application.ini", "App")
    libxul = args.product_root / "libxul.so"
    runtime_archive = args.runtime_support / "floorp-linux-x86_64-moz-artifact.tar.xz"
    with tarfile.open(runtime_archive, mode="r:xz") as runtime_tar:
        member = runtime_tar.extractfile("floorp/libxul.so")
        runtime_libxul = hashlib.file_digest(member, "sha256").hexdigest() if member else None
    if not libxul.is_file() or sha256(libxul) != runtime_libxul:
        failures.append("product libxul.so differs from the Daily Debug Runtime")

    with zipfile.ZipFile(args.product_root / "omni.ja") as omni:
        noraneko = sorted(n for n in omni.namelist() if n.startswith("chrome/noraneko/"))[:3]
    if not noraneko:
        failures.append("noraneko chrome is absent from the packaged product")
    with zipfile.ZipFile(args.product_root / "browser/omni.ja") as omni:
        xhtml = omni.read("chrome/browser/content/browser/browser.xhtml")
    if b"chrome://noraneko-startup/content/chrome_root.js" not in xhtml:
        failures.append("packaged browser.xhtml does not load noraneko")
    plan = json.loads(cohort.PLAN.read_text(encoding="utf-8"))
    cohorts = cohort.materialize(plan, args.runtime)
    staged_root = args.support / "mochitest/browser"
    for c in cohorts:
        for path in (c["manifest"], *c["tests"]):
            staged = staged_root / path
            if not staged.is_file() or staged.read_bytes() != (args.runtime / path).read_bytes():
                failures.append(f"packaged test material differs from the Daily source: {path}")

    mozinfo = json.loads((args.support / "mochitest/mozinfo.json").read_text())
    if mozinfo.get("debug") is not True:
        failures.append("Daily test support is not from a Debug Runtime")

    record = {
        "status": "BOUND" if not failures else "REJECTED",
        "failures": failures,
        "runtime": {"commit": head, "release": release["url"], "daily_run": daily_run},
        "floorp": {"commit": git(args.floorp_source, "rev-parse", "HEAD"),
                   "tree": git(args.floorp_source, "rev-parse", "HEAD^{tree}")},
        "product": {"archive": args.product_archive.name, "sha256": sha256(args.product_archive),
                    "application": product_app, "platform": product_platform,
                    "floorp_sha256": sha256(args.product_root / "floorp"),
                    "libxul_sha256": sha256(libxul) if libxul.is_file() else None,
                    "noraneko_chrome_sample": noraneko},
        "cohort": {"planned": sum(len(c["tests"]) for c in cohorts),
                   "manifests": [c["manifest"] for c in cohorts]},
    }
    args.output.write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(json.dumps({"status": record["status"], "failures": failures}))
    return 0 if not failures else 1


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    b = sub.add_parser("bind")
    for flag in ("runtime", "runtime-support", "support", "floorp-source", "product-archive",
                 "product-root", "output"):
        b.add_argument(f"--{flag}", type=Path, required=True)
    args = p.parse_args()
    return bind(args)


if __name__ == "__main__":
    sys.exit(main())
