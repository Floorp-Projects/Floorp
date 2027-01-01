#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$GITHUB_REPOSITORY" == Floorp-Projects/Floorp ]]
[[ "$GITHUB_REF" == refs/heads/main ]]
if [[ "$GITHUB_EVENT_NAME" != workflow_dispatch ]]; then
  [[ "$GITHUB_EVENT_NAME" == schedule && "$GITHUB_RUN_ATTEMPT" == 1 && "$GITHUB_REF_PROTECTED" == true ]]
  [[ "$GITHUB_WORKFLOW_REF" == Floorp-Projects/Floorp/.github/workflows/daylight-cycle.yml@refs/heads/main ]]
fi
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]]
[[ "$MOZ_BUILD_DATE" =~ ^[0-9]{14}$ ]]
export DEVELOPER_DIR=/Applications/Xcode_27.2.app/Contents/Developer
[[ "$(xcodebuild -version)" == "$(printf 'Xcode 27.2\nBuild version 27B52')" ]]
[[ "$(xcrun --sdk macosx --show-sdk-version)" == 27.2 ]]
sdk="$(xcrun --sdk macosx --show-sdk-path)"
[[ -d "$sdk" && "$sdk" == "$DEVELOPER_DIR/Platforms/MacOSX.platform/Developer/SDKs/"* ]]
export FLOORP_LOCAL_MACOS_SDK="$sdk" MACOS_SDK_DIR="$sdk"
floorp=$GITHUB_WORKSPACE
support="$floorp/.github/daylight"
cd "$floorp/runtime"
rev=89636e493a61cfabe77203fbedafba3f2c6c5cb0
test "$(git rev-parse HEAD)" = "$rev"
test "$(git rev-parse 'HEAD^{tree}')" = 10f49f5a1182f24827c30f49a8aecf304f9bf543
test -z "$(git status --porcelain)"
export MOZBUILD_STATE_PATH="$RUNNER_TEMP/mozbuild"
python3 -B "$support/beta.py" apply
case "$1" in
  build)
    [[ "$ARCH" == aarch64 || "$ARCH" == x86_64 ]]
    (( $(df -Pk "$PWD" | awk 'END {print $4}') >= 30 * 1024 * 1024 ))
    export GITHUB_WORKSPACE="$PWD" MOZCONFIG="$PWD/mozconfig" MOZ_OBJDIR="$PWD/obj-$ARCH-apple-darwin"
    export CARGO_HOME="$RUNNER_TEMP/cargo" RUSTUP_HOME="$RUNNER_TEMP/rustup"
    for patch in .github/patches/upstream/*.patch; do
      git apply --ignore-space-change --ignore-whitespace "$patch"
    done
    scripts=.github/workflows/scripts
    git show "$rev:$scripts/setup-floorp.sh" > "$RUNNER_TEMP/original.sh"
    python3 "$support/mac_setup.py" "$RUNNER_TEMP/original.sh" "$RUNNER_TEMP/native.sh"
    bash "$scripts/setup-rust.sh" mac "$ARCH" ''
    FLOORP_RUNTIME_VALIDATION_FLAVOR=daylight bash "$RUNNER_TEMP/native.sh" mac "$ARCH" false false '' '' "$MOZ_BUILD_DATE"
    python3 "$support/native.py" prepare
    ./mach configure
    ./mach environment --format=json --verbose --output "$RUNNER_TEMP/config.json"
    python3 "$support/native.py" effective "$RUNNER_TEMP/config.json" mac "$ARCH"
    MOZ_NOSPAM=1 ./mach build --jobs=2
    MOZ_NOSPAM=1 ./mach package
    images=("$MOZ_OBJDIR"/dist/floorp*.mac.dmg)
    [[ ${#images[@]} == 1 && -s "${images[0]}" ]]
    cp "${images[0]}" "$RUNNER_TEMP/daylight-$ARCH.dmg"
    ;;
  assemble)
    export SDKROOT="$sdk"
    LIPO="$(xcrun --find lipo)"
    export LIPO
    mkdir "$RUNNER_TEMP/stage" "$RUNNER_TEMP/product"
    for arch in x86_64 aarch64; do
      mount="$RUNNER_TEMP/mount-$arch"
      mkdir "$mount"
      hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$RUNNER_TEMP/daylight-$arch.dmg"
      trap 'hdiutil detach "$mount" -quiet' EXIT
      apps=("$mount"/*.app)
      [[ ${#apps[@]} == 1 && -d "${apps[0]}" && ! -L "${apps[0]}" ]]
      copy="$RUNNER_TEMP/$arch/Floorp Daylight.app"
      mkdir "$RUNNER_TEMP/$arch"
      ditto "${apps[0]}" "$copy"
      hdiutil detach "$mount" -quiet
      trap - EXIT
      test "$("$LIPO" -archs "$copy/Contents/MacOS/floorp")" = "${arch/aarch64/arm64}"
      grep -Fx "BuildID=$MOZ_BUILD_DATE" "$copy/Contents/Resources/application.ini"
    done
    app="$RUNNER_TEMP/product/Floorp Daylight.app"
    mv "$RUNNER_TEMP/x86_64/Floorp Daylight.app" "$app"
    ./mach python toolkit/mozapps/installer/unify.py "$app" "$RUNNER_TEMP/aarch64/Floorp Daylight.app"
    archs="$("$LIPO" -archs "$app/Contents/MacOS/floorp")"
    echo "Universal Daylight architectures: $archs"
    [[ "$archs" == "x86_64 arm64" || "$archs" == "arm64 x86_64" ]]
    (cd "$floorp" && bash "$support/inject.sh" "$app/Contents/Resources")
    ./mach python .github/workflows/scripts/repack_mac_debug_runtime.py --app "$app" \
      --expected-build-id "$MOZ_BUILD_DATE" --compiled-source-commit "$rev" --evidence "$RUNNER_TEMP/omni.json"
    python3 "$support/check.py" product "$RUNNER_TEMP/product" macos
    ;;
  *) exit 2 ;;
esac
