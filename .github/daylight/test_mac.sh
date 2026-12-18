#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# No Apple tools or identities. Exercise each mode in its own shell.
set -euo pipefail
RUNNER_TEMP="$(mktemp -d)"
export RUNNER_TEMP
export RUNNER_ENVIRONMENT=github-hosted
trap 'rm -rf -- "$RUNNER_TEMP"' EXIT
mkdir -p "$RUNNER_TEMP/unsigned/Floorp Daylight.app/Contents"
log="$RUNNER_TEMP/log"
cat > "$RUNNER_TEMP/rcodesign" <<'EOS'
#!/usr/bin/env bash
echo "rcodesign $*" >> "$RUNNER_TEMP/log"
EOS
chmod +x "$RUNNER_TEMP/rcodesign"
record() { echo "$*" >> "$log"; }
base64() { cat; }
security() {
  record security "$@"
  case "$1" in
    import)
      grep -Fxq "security list-keychains -d user -s $RUNNER_TEMP/daylight.keychain-db" "$log" || return 42 ;;
    find-identity) printf '  1) %040d "Developer ID Application: Test (DV2U35YBHT)"
' 1 ;;
  esac
}
python3() {
  record python3 "$@"
  if [[ $2 == signed-mac && $3 == "$RUNNER_TEMP/${reject:-none}/Floorp Daylight.app" ]]; then
    return 41
  fi
}
openssl() { echo fake; }
codesign() { record codesign "$@"; }
xcrun() { record xcrun "$@"; }
spctl() { record spctl "$@"; }
plutil() { echo "$ID"; }
hdiutil() {
  record hdiutil "$@"
  if [[ "$1" == attach ]]; then mkdir -p "$RUNNER_TEMP/daylight-volume/Floorp Daylight.app/Contents/MacOS"; fi
}
mode() ( set -- "$1"; source .github/daylight/mac.sh )
set +e
RUNNER_ENVIRONMENT=self-hosted P12=fixture PASSWORD=test mode sign
status=$?
set -e
test "$status" -ne 0
test ! -s "$log"
set +e
reject=unsigned P12=fixture PASSWORD=test mode sign
status=$?
set -e
test "$status" -eq 41
test ! -e "$RUNNER_TEMP/daylight.p12"
grep -q '^security delete-keychain ' "$log"
if grep -q '^hdiutil create ' "$log"; then exit 1; fi
rmdir "$RUNNER_TEMP/signed"
: > "$log"
P12=fixture PASSWORD=test mode sign
test ! -e "$RUNNER_TEMP/daylight.p12"
test ! -e "$RUNNER_TEMP/unsigned/Floorp Daylight.app/Contents/embedded.provisionprofile"
grep -q '^python3 .github/daylight/check.py signed-mac .*unsigned/Floorp Daylight.app$' "$log"
grep -q '^security delete-keychain ' "$log"
grep -q '^python3 .github/daylight/mac.py ' "$log"
grep -qF -- "-srcfolder $RUNNER_TEMP/unsigned " "$log"
grep -q '^codesign --sign ' "$log"
set +e
reject=daylight-volume ID=app.floorp.FloorpDaylight NOTARY=fixture mode notarize
status=$?
set -e
test "$status" -eq 41
test ! -e "$RUNNER_TEMP/daylight-api.json"
test ! -e "$RUNNER_TEMP/daylight-macos-tree.tar"
grep -q '^hdiutil detach ' "$log"
if grep -q '^spctl ' "$log"; then exit 1; fi
mv "$RUNNER_TEMP/daylight-volume" "$RUNNER_TEMP/rejected"
: > "$log"
ID=app.floorp.FloorpDaylight NOTARY=fixture mode notarize
test ! -e "$RUNNER_TEMP/daylight-api.json"
test -s "$RUNNER_TEMP/daylight-macos-tree.tar"
grep -q '^rcodesign notary-submit ' "$log"
grep -q '^xcrun stapler validate ' "$log"
grep -q '^spctl --assess --type execute .*Floorp Daylight.app$' "$log"
grep -q '^python3 .github/daylight/check.py signed-mac .*daylight-volume/Floorp Daylight.app$' "$log"
grep -q '^hdiutil detach ' "$log"
mv "$RUNNER_TEMP/daylight-volume" "$RUNNER_TEMP/checked"
: > "$log"
set +e
ID=app.floorp.Floorp NOTARY=fixture mode notarize
status=$?
set -e
test "$status" -ne 0
test ! -e "$RUNNER_TEMP/daylight-api.json"
grep -q '^hdiutil detach ' "$log"
if grep -q '^spctl ' "$log"; then exit 1; fi
