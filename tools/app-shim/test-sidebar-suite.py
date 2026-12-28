# SPDX-License-Identifier: MPL-2.0
"""Run all mandatory native sidebar cases on one packaged candidate."""

import argparse
import hashlib
import subprocess
import sys
from pathlib import Path

from sidebar_build_provenance import (
    receipt_path,
    source_revision,
    verify_build,
    require_same_build,
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--expected-revision")
    parser.add_argument(
        "--expected-build-kind",
        choices=["pr-chrome-overlay", "release-overlay"],
        default="pr-chrome-overlay",
    )
    args = parser.parse_args()
    if not __debug__:
        raise SystemExit("Assertions required")
    root = Path(__file__).resolve().parent
    checkout = root.parents[1]
    revision = source_revision(checkout)
    candidate = args.candidate.resolve()
    receipt = verify_build(candidate, revision, args.expected_build_kind)
    if (args.expected_revision and args.expected_revision != revision) or receipt[
        "build_provenance"
    ] != "verified":
        print(
            "Candidate and checkout must match the requested revision", file=sys.stderr
        )
        return 2

    def fingerprints():
        return [
            hashlib.sha256(path.read_bytes()).hexdigest()
            for path in (candidate / "Contents/Info.plist", receipt_path(candidate))
        ]

    pinned = fingerprints()

    def validate():
        require_same_build(candidate, receipt)
        if source_revision(checkout) != revision or fingerprints() != pinned:
            print("Suite checkout, manifest or receipt changed", file=sys.stderr)
            raise SystemExit(2)

    for case, runner, options in [
        (
            "badge consent, live counts, dismissal and snapshot recovery",
            "live-badge",
            [],
        ),
        ("two-window Hub persistence", "hub-restart", []),
        ("500-tab UI responsiveness", "live-badge", ["--restore-scale"]),
        ("payment popup isolation", "payment-popup", []),
    ]:
        validate()
        print(f"Required: {case}", flush=True)
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                str(root / f"test-sidebar-{runner}.py"),
                str(candidate),
                "--expected-revision",
                revision,
                "--expected-build-kind",
                args.expected_build_kind,
                *options,
            ]
        )
        validate()
        if result.returncode:
            return 2 if result.returncode == 2 else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
