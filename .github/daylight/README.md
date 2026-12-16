# Daylight OS signing

Run **Daylight OS signing** only on protected main. The default check runs tests
without credentials. For a product run, one of the three authorized maintainers
selects windows or macos and supplies the independently checked Actions artifact
ID and SHA-256 of the ZIP. A dispatch approves just that OS and those bytes.
Check available SignPath volume for both Windows submissions and emergency
Stable headroom before dispatch. The workflow checks outstanding release runs
but cannot reserve quota or preempt a request already submitted.

The producer contract is a first-attempt, successful manual run of
.github/workflows/daylight-candidate.yml at the same Floorp main SHA.
The builder currently targets Linux and Windows x86_64. Leave macOS signing idle until the universal producer and its profile are qualified.
Validation runs, private test packages and the legacy beta release are ineligible.
The artifact names are daylight-windows-unsigned (setup.exe and core/) and
daylight-macos-unsigned (Floorp Daylight.app/). Preserve exact casing and files,
including hidden files. Do not supply symlinks. Use the verified Daylight updater,
both public trust anchors and the Daylight route before building omni.ja.

The Windows jobs reuse the Floorp project, release-signing policy and the two
artifact configurations. Confirm the SignPath origin policy accepts this workflow
and Daylight filenames before spending quota. Never rename the Daylight product
to match Stable. The macOS steps reuse the Developer ID certificate and notary
credentials. Register the Developer ID profile for app.floorp.FloorpDaylight as
DAYLIGHT_APPLE_PROVISIONING_PROFILE_BASE64. The XML files here are from Runtime
89636e493a61cfabe77203fbedafba3f2c6c5cb0 security/mac/hardenedruntime/production,
with the browser application identifier set to DV2U35YBHT.app.floorp.FloorpDaylight.

Actions artifacts in this public repository may be downloadable by GitHub users.
Respect the initial distribution hold before exposing product binaries. Outputs
expire after one day. No release, tag, update feed or MAR signing is performed.
Before promotion, verify Windows Authenticode and Gatekeeper on native systems,
create full MARs from the final signed trees and use the private Daylight signer.
Keep the five Daylight feeds empty until the initial distribution is approved.
