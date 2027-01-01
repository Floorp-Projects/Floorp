#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Run the actual assembly branch with disposable mounts and no Apple tools.
set -euo pipefail
script="$PWD/.github/daylight/universal.sh"
root="$(mktemp -d)"
trap 'rm -rf -- "$root"' EXIT
mkdir -p "$root/runtime" "$root/.github/daylight"
export GITHUB_WORKSPACE="$root" RUNNER_ENVIRONMENT=github-hosted
export GITHUB_REPOSITORY=Floorp-Projects/Floorp GITHUB_REF=refs/heads/main
export GITHUB_EVENT_NAME=workflow_dispatch MOZ_BUILD_DATE=20261217020814
uname() { if [[ $1 == -s ]]; then echo Darwin; else echo arm64; fi; }
xcodebuild() { printf 'Xcode 27.2\nBuild version 27B52\n'; }
xcrun() {
  case "$*" in
    *--show-sdk-version) echo 27.2 ;;
    *--show-sdk-path) echo "$DEVELOPER_DIR/Platforms/MacOSX.platform/Developer/SDKs/test" ;;
    '--find lipo') echo mock_lipo ;;
    *) return 1 ;;
  esac
}
git() {
  case "$*" in
    'rev-parse HEAD') echo 89636e493a61cfabe77203fbedafba3f2c6c5cb0 ;;
    'rev-parse HEAD^{tree}') echo 10f49f5a1182f24827c30f49a8aecf304f9bf543 ;;
    'status --porcelain') : ;;
    *) return 1 ;;
  esac
}
hdiutil() {
  if [[ $1 == attach ]]; then mkdir "$5/Test.app"; fi
}
ditto() {
  mkdir -p "$2/Contents/Resources"
  echo "BuildID=$MOZ_BUILD_DATE" > "$2/Contents/Resources/application.ini"
}
mock_lipo() {
  [[ $1 == -archs && $2 == */Contents/MacOS/floorp ]] || return 1
  case "$2" in
    */x86_64/*) echo x86_64 ;;
    */aarch64/*) echo arm64 ;;
    */product/*)
      if [[ $result == error ]]; then echo "arm64 x86_64"; return 1; fi
      echo "$result" ;;
    *) return 1 ;;
  esac
}
python3() {
  if [[ $1 == -B && $2 == "$root/.github/daylight/beta.py" && $3 == apply ]]; then
    echo beta-apply >> "$RUNNER_TEMP/log"
    return 0
  fi
  [[ $# == 4 && $1 == "$root/.github/daylight/check.py" && $2 == product &&
     $3 == "$RUNNER_TEMP/product" && $4 == macos ]] || return 1
  echo validate >> "$RUNNER_TEMP/log"
}
echo 'echo inject >> "$RUNNER_TEMP/log"' > "$root/.github/daylight/inject.sh"
cat > "$root/runtime/mach" <<'MACH'
#!/usr/bin/env bash
case "$2" in
  */unify.py) echo unify >> "$RUNNER_TEMP/log" ;;
  */repack_mac_debug_runtime.py) echo repack >> "$RUNNER_TEMP/log" ;;
  *) exit 1 ;;
esac
MACH
chmod +x "$root/runtime/mach"
# Provide a temporary SDK directory in place of the absolute Xcode path.
sed 's|^export DEVELOPER_DIR=.*|export DEVELOPER_DIR="$GITHUB_WORKSPACE/sdk"|' "$script" > "$root/assemble.sh"
mkdir -p "$root/sdk/Platforms/MacOSX.platform/Developer/SDKs/test"
for result in 'x86_64 arm64' 'arm64 x86_64' '' arm64 x86_64 'arm64 arm64' 'x86_64 arm64 i386' error; do
  export RUNNER_TEMP
  RUNNER_TEMP="$(mktemp -d "$root/run.XXXXXX")"
  set +e
  (set -e; source "$root/assemble.sh" assemble)
  status=$?
  set -e
  case "$result" in
    'x86_64 arm64'|'arm64 x86_64')
      [[ $status == 0 && $(cat "$RUNNER_TEMP/log") == $'beta-apply\nunify\ninject\nrepack\nvalidate' ]] ;;
    *) [[ $status != 0 && $(cat "$RUNNER_TEMP/log") == $'beta-apply\nunify' ]] ;;
  esac
done
