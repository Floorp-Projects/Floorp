# SPDX-License-Identifier: MPL-2.0
"""Check SignPath output before repacking. Windows validates Authenticode trust."""

import hashlib
from pathlib import Path
import struct
import sys


def has_certificate(path: Path) -> bool:
    with path.open("rb") as stream:
        if stream.read(2) != b"MZ":
            raise ValueError(f"Not a PE file: {path}")
        stream.seek(60)
        pe = struct.unpack("<I", stream.read(4))[0]
        stream.seek(pe)
        if stream.read(4) != b"PE\0\0":
            raise ValueError(f"Invalid PE signature: {path}")
        stream.seek(pe + 24)
        magic = struct.unpack("<H", stream.read(2))[0]
        # PE32 and PE32+ place the data directories at different offsets.
        directories = {0x10B: 96, 0x20B: 112}[magic]
        stream.seek(pe + 24 + directories + 4 * 8)
        offset, size = struct.unpack("<II", stream.read(8))
        if not offset or size < 8 or offset + size > path.stat().st_size:
            return False
        stream.seek(offset)
        length, revision, kind = struct.unpack("<IHH", stream.read(8))
        return 8 < length <= size and revision == 0x200 and kind == 2


def binaries(root: Path) -> set[Path]:
    paths = set()
    for path in root.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected symlink: {path}")
        if path.is_file() and path.suffix.lower() in {".exe", ".dll"}:
            paths.add(path.relative_to(root))
    if Path("core/floorp.exe") not in paths or Path("setup.exe") not in paths:
        raise ValueError(f"Missing core/floorp.exe or setup.exe in {root}")
    return paths


def digest(path: Path) -> bytes:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.digest()


def check(before: Path, after: Path) -> None:
    expected, actual = binaries(before), binaries(after)
    if expected != actual:
        raise ValueError(f"SignPath binary inventory changed: {sorted(expected ^ actual)}")
    errors = []
    for name in sorted(expected):
        original, result = before / name, after / name
        if not has_certificate(result):
            errors.append(f"Missing embedded signature: {name}")
        elif has_certificate(original) and digest(original) != digest(result):
            errors.append(f"Previously signed binary changed: {name}")
    if errors:
        raise ValueError("\n".join(errors))
    print(f"Embedded signature inventory checked for {len(expected)} Windows binaries")


if __name__ == "__main__":
    check(Path(sys.argv[1]), Path(sys.argv[2]))
