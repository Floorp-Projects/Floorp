# SPDX-License-Identifier: MPL-2.0
"""Require an intact Daylight tree before building the Windows installer."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
from check_windows_signing import digest, has_certificate


def inventory(root):
    files = set()
    for path in root.rglob("*"):
        if path.is_symlink():
            raise ValueError("Unexpected link")
        if path.is_file():
            files.add(path.relative_to(root))
    required = {
        Path("setup.exe"),
        Path("core/floorp-daylight.exe"),
        Path("core/updater.exe"),
    }
    if not required <= files or Path("core/floorp.exe") in files:
        raise ValueError("Expected only Daylight")
    return files


def verify(before, after):
    files = inventory(before)
    if files != inventory(after):
        raise ValueError("SignPath changed file inventory")
    for name in sorted(files):
        old, new = before / name, after / name
        if name.suffix.lower() in {".exe", ".dll"}:
            if not has_certificate(new):
                raise ValueError(f"Missing certificate for {name}")
            if not has_certificate(old):
                continue
        if digest(old) != digest(new):
            raise ValueError(f"Unexpected change to {name}")


if __name__ == "__main__":
    verify(Path(sys.argv[1]), Path(sys.argv[2]))
