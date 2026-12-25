#!/bin/bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
umask 077
app="$RUNNER_TEMP/unsigned/Floorp Daylight.app"
out="$RUNNER_TEMP/signed"
dmg="$out/floorp-daylight-macOS-universal.dmg"
case "$1" in
  sign)
    [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
    : "${P12:?Developer ID certificate required}" "${PASSWORD:?P12 password required}"
    mkdir "$out"
    cert="$RUNNER_TEMP/daylight.p12"
    keychain="$RUNNER_TEMP/daylight.keychain-db"
    trap 'rm -f "$cert"; security delete-keychain "$keychain" || true' EXIT
    printf '%s' "$P12" | base64 -D > "$cert"
    unset P12
    pass="$(openssl rand -hex 32)"
    security create-keychain -p "$pass" "$keychain"
    security unlock-keychain -p "$pass" "$keychain"
    # codesign also consults the user search list on the disposable macOS runner.
    security list-keychains -d user -s "$keychain"
    security import "$cert" -k "$keychain" -P "$PASSWORD" -T /usr/bin/codesign
    unset PASSWORD
    security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$keychain" >/dev/null
    identity="$(security find-identity -v -p codesigning "$keychain" |
      sed -nE 's/^[[:space:]]*[0-9]+\) ([A-F0-9]{40}) "Developer ID Application: .*\(DV2U35YBHT\)".*/\1/p')"
    [[ "$identity" =~ ^[A-F0-9]{40}$ ]]
    python3 .github/daylight/mac.py "$identity" "$keychain"
    python3 .github/daylight/check.py signed-mac "$app"
    hdiutil create -volname 'Floorp Daylight' -srcfolder "$RUNNER_TEMP/unsigned" -format UDZO "$dmg"
    codesign --sign "$identity" --keychain "$keychain" --timestamp "$dmg"
    codesign --verify "$dmg"
    ;;
  notarize)
    : "${NOTARY:?Missing Apple API key}"
    key="$RUNNER_TEMP/daylight-api.json"
    trap 'rm -f "$key"' EXIT
    printf '%s' "$NOTARY" > "$key"
    unset NOTARY
    "$RUNNER_TEMP/rcodesign" notary-submit --api-key-file "$key" --wait "$dmg"
    xcrun stapler staple "$dmg"
    xcrun stapler validate "$dmg"
    hdiutil verify "$dmg"
    codesign --verify "$dmg"
    mount="$RUNNER_TEMP/daylight-volume"
    mkdir "$mount"
    hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$dmg"
    trap 'rm -f "$key"; hdiutil detach "$mount" -quiet' EXIT
    installed="$mount/Floorp Daylight.app"
    test -d "$installed/Contents/MacOS"
    test "$(plutil -extract CFBundleIdentifier raw "$installed/Contents/Info.plist")" = app.floorp.FloorpDaylight
    codesign --verify --deep --strict --all-architectures "$installed"
    python3 .github/daylight/check.py signed-mac "$installed"
    spctl --assess --type execute "$installed"
    COPYFILE_DISABLE=1 tar -cf "$RUNNER_TEMP/daylight-macos-tree.tar" -C "$mount" 'Floorp Daylight.app'
    ;;
  *) exit 2 ;;
esac
