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
Linux and Windows target x86_64. The macOS job requires retain=true because it
transfers both DMGs using same-run artifacts. Do not start it before artifact
exposure is approved. Only a first-attempt pair with matching BuildIDs may
enter universal assembly. Both architectures use production optimization,
the Daylight MAR pair and Xcode 27.2 (27B52). The native setup adaptation
comes from Floorp-Signing-Validation 0138f41874be82cced0b0e8932dd5849b2f57c99.
Leave signing idle until the universal product and its profile are qualified.
Validation runs, private test packages and the legacy beta release are ineligible.
The artifact names are daylight-windows-unsigned (setup.exe and core/) and
daylight-macos-unsigned (Floorp Daylight.app/). Preserve exact casing and files,
including hidden files. Do not supply symlinks. Use the verified Daylight updater,
both public trust anchors and the Daylight route before building omni.ja.

The Windows jobs share the Floorp project and release-signing policy. Submit
daylight-windows-core to `daylight-core-signing` and daylight-windows-installer
to `daylight-stub-signing`. The shared policy accepts other workflows too.
Before approving each request, match the protected Floorp-Projects/Floorp main
commit, daylight-os-signing.yml dispatch, run ID and uploaded artifact ID
to the corresponding GitHub Actions step. Never rename the Daylight product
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

## Full update input

Use the same protected Floorp commit and Daylight sequence for all three
builds. Keep the public artifact hold in mind for every retained build.
Windows and macOS must finish the separate signing workflow successfully.
The macOS companion tree is taken from the verified mounted, stapled DMG.
The Linux build supplies the matching host mar tool and packaging scripts.
Rebuild precomplete after injecting Floorp so future updates remove old files.

Select the mar target in the candidate workflow. Supply installer artifact ID
and ZIP SHA-256 as ID:SHA256 for daylight-windows-signed, daylight-macos-signed
and daylight-linux-unsigned. The companion files must belong to those exact
runs. API access is confined to collection. The packaging step requires all
three products to use the same Daylight version. No key is available there.
The result contains three final installers, three unsigned full MARs and
candidate-metadata.json. Record its ZIP ID and digest for the private Daylight
MAR approval. Never serve the unsigned MARs. Verify the signed results with
the actual updater and reject a foreign update before enabling any offer.
