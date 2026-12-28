# SPDX-License-Identifier: MPL-2.0
"""Run all mandatory native sidebar cases on one packaged candidate."""

import argparse
import subprocess
import sys
from pathlib import Path

from sidebar_build_provenance import source_revision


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
    revision = args.expected_revision or source_revision(root.parents[1])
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
        print(f"Required: {case}", flush=True)
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                str(root / f"test-sidebar-{runner}.py"),
                str(args.candidate.resolve()),
                "--expected-revision",
                revision,
                "--expected-build-kind",
                args.expected_build_kind,
                *options,
            ]
        )
        if result.returncode:
            return 2 if result.returncode == 2 else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
