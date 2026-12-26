#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0

import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(
        description="Adapt the pinned setup script for native macOS"
    )
    parser.add_argument("original", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        source = args.original.read_bytes()
        sed_arguments = b' "s|${OLD}|${NEW}|g" ./build/application.ini.in\n'
        cache_lookup = (
            b'SCCACHE_BIN="${SCCACHE_PATH:-}"\n'
            b'if [[ -z "$SCCACHE_BIN" ]]; then\n'
            b'  SCCACHE_BIN="$(command -v sccache || true)"\n'
            b"fi\n"
        )
        changes = (
            (
                "local-sdk",
                b'  echo "ac_add_options --with-macos-sdk=$(echo ~)/macos-sdk" >> mozconfig\n',
                b'  printf "ac_add_options --with-macos-sdk=%q\\n" "$FLOORP_LOCAL_MACOS_SDK" >> mozconfig\n',
            ),
            (
                "apt-install",
                b"sudo apt update -y\nsudo apt install msitools -y\n",
                b"",
            ),
            (
                "bsd-sed",
                b"sed -i" + sed_arguments,
                b"/usr/bin/sed -i ''" + sed_arguments,
            ),
            ("hosted-cache", cache_lookup, b'SCCACHE_BIN=""\n'),
        )
        for name, original, replacement in changes:
            count = source.count(original)
            if count != 1:
                raise ValueError(
                    f"{name} anchor must match exactly once, found {count}"
                )
            source = source.replace(original, replacement)
        with args.output.open("xb") as output:
            output.write(source)
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
