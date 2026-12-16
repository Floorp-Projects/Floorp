#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
[[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$GITHUB_REPOSITORY" == Floorp-Projects/Floorp ]]
[[ "$GITHUB_REF" == refs/heads/main && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$TARGET" == windows || "$TARGET" == linux ]]
[[ "$SEQUENCE" =~ ^[1-9][0-9]{0,4}$ ]]
(( SEQUENCE <= 65535 ))
floorp=$GITHUB_WORKSPACE
support="$floorp/.github/daylight"
mkdir "$RUNNER_TEMP/product" "$RUNNER_TEMP/stage"
export MOZ_BUILD_DATE="$(date -u +%Y%m%d%H%M%S)"
(
  cd "$floorp/runtime"
  export GITHUB_WORKSPACE="$PWD"
  test "$(git rev-parse HEAD)" = 89636e493a61cfabe77203fbedafba3f2c6c5cb0
  test "$(git rev-parse 'HEAD^{tree}')" = 10f49f5a1182f24827c30f49a8aecf304f9bf543
  test -z "$(git status --porcelain)"
  for patch in .github/patches/upstream/*.patch; do
    git apply --ignore-space-change --ignore-whitespace "$patch"
  done
  scripts=.github/workflows/scripts
  bash "$scripts/setup-rust.sh" "$TARGET" x86_64 ''
  bash "$scripts/allocate-swap.sh" x86_64
  # Select only the identity adapter. No validation installer or test MAR inputs.
  FLOORP_RUNTIME_VALIDATION_FLAVOR=daylight bash "$scripts/setup-floorp.sh" "$TARGET" x86_64 false false '' '' "$MOZ_BUILD_DATE"
  python3 "$support/native.py" prepare
  ./mach configure
  ./mach environment --format=json --verbose --output "$RUNNER_TEMP/config.json"
  python3 "$support/native.py" effective "$RUNNER_TEMP/config.json" "$TARGET"
  ./mach build --jobs="$(nproc)"
  ./mach package
  shopt -s nullglob
  if [[ "$TARGET" == windows ]]; then
    installers=(obj-x86_64-pc-windows-msvc/dist/*.installer.exe)
    test "${#installers[@]}" -eq 1
    7z x "${installers[0]}" -o"$RUNNER_TEMP/product"
  else
    archives=(obj-x86_64-pc-linux-gnu/dist/floorp-*.tar.xz)
    test "${#archives[@]}" -eq 1
    tar -xJf "${archives[0]}" -C "$RUNNER_TEMP/product"
  fi
)
app="$RUNNER_TEMP/product/core"
if [[ "$TARGET" == linux ]]; then app="$RUNNER_TEMP/product/floorp"; fi
test -s "$app/modules/UpdateUtils.sys.mjs"
test ! -e "$app/omni.ja"
deno install --frozen --allow-scripts
buildid2="$(deno run -A tools/scripts/gen-uuid.ts)"
deno eval '
  import {assembleDaylightProduct} from "./tools/experimental-candidate.ts";
  const [app, build, uuid, sequence, staging] = Deno.args;
  console.log(await assembleDaylightProduct(app, build, uuid, sequence, staging));
' "$app" "$MOZ_BUILD_DATE" "$buildid2" "$SEQUENCE" "$RUNNER_TEMP/stage"
test -s "$app/noraneko-candidate/noraneko.manifest"
test ! -e "$app/distribution/policies.json"
if [[ "$TARGET" == windows ]]; then
  python3 "$support/check.py" product "$RUNNER_TEMP/product" windows
else
  test "$("$app/updater" --floorp-snapshot-mar-channel)" = "Floorp snapshot MAR: 'floorp-daylight'"
  grep -Fx 'ACCEPTED_MAR_CHANNEL_IDS=floorp-daylight' "$app/update-settings.ini"
  tar -cJf "$RUNNER_TEMP/floorp-daylight-linux-x86_64.tar.xz" -C "$RUNNER_TEMP/product" floorp
fi
