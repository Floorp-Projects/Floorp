#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
cd "$GITHUB_WORKSPACE"
support="$PWD/.github/starlight"
work="$(mktemp -d "$RUNNER_TEMP/starlight.XXXXXXXX")"
export STAGE="$work"
MOZ_BUILD_DATE="$(date -u +%Y%m%d%H%M%S)"
export MOZ_BUILD_DATE
python3 -B "$support/preview.py" prepare
(
  cd runtime
  export GITHUB_WORKSPACE="$PWD"
  for patch in .github/patches/upstream/*.patch; do
    git apply --ignore-space-change --ignore-whitespace "$patch"
  done
  scripts=.github/workflows/scripts
  bash "$scripts/setup-rust.sh" linux x86_64 ''
  bash "$scripts/allocate-swap.sh" x86_64
  FLOORP_RUNTIME_VALIDATION_FLAVOR=starlight bash "$scripts/setup-floorp.sh" linux x86_64 false false '' '' "$MOZ_BUILD_DATE"
  ./mach configure
  ./mach environment --format=json --verbose --output "$work/config.json"
  python3 -B "$support/preview.py" config
  ./mach build --jobs="$(nproc)"
  ./mach package
)
shopt -s nullglob
archives=(runtime/obj-x86_64-pc-linux-gnu/dist/floorp-*.tar.xz)
[[ ${#archives[@]} == 1 && -s "${archives[0]}" && ! -L "${archives[0]}" ]]
deno install --frozen --allow-scripts
buildid2="$(deno run -A tools/scripts/gen-uuid.ts)"
export BUILD_ID2="$buildid2"
deno eval '
  import { assembleStarlightPreview } from "./tools/experimental-candidate.ts";
  const [file, build, uuid, sequence, work] = Deno.args;
  await assembleStarlightPreview(file, build, uuid, sequence, work, work + "/out");
' "$PWD/${archives[0]}" "$MOZ_BUILD_DATE" "$buildid2" "$GITHUB_RUN_NUMBER" "$work"
python3 -B "$support/preview.py" verify
