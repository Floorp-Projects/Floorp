# Daylight OS signing

Run **Daylight OS signing** only on protected main. The default check runs tests
without credentials. For a product run, one of the three authorized maintainers
selects windows or macos and supplies the independently checked Actions artifact
ID and SHA-256 of the ZIP. A dispatch approves just that OS and those bytes.
Check available SignPath volume for both Windows submissions and emergency
Stable headroom before dispatch. The workflow checks outstanding release runs
but cannot reserve quota or preempt a request already submitted.

The producer contract is a first-attempt, successful manual run of
.github/workflows/daylight-candidate.yml on protected main. Before signing,
review candidate.json in a PR. Pin one product commit and sequence, three
successful run IDs and the exact artifact IDs and ZIP SHA-256 values for
Windows, macOS, Linux and its host tools. Verify the producer revision and
the diff to current main, including fixes that may require a rebuild.
Replace the entire set for a new candidate. No dispatch parameter can
select another product revision. Expired artifacts remain ineligible.

By default, both OS signing jobs and MAR collection use one protected main
revision. If main advances, review the diff for every signer before reuse.
Commit signed-receipts.json next to candidate.json through a reviewed PR.
Pin candidate_sha256 to the raw candidate.json SHA-256. For windows and mac,
record the signing run id and head_sha, plus installer with id and digest
(sha256: prefix). Include the mac companion with its own id and digest.
Use the successful first attempt on protected main and verify the original
dispatch against the candidate. Remove stale receipts when replacing a
candidate. The collector compares signing workflow, helper, entitlement,
installer and candidate blobs and modes across revisions. Review changes to
any indirect dependencies and extend SIGNING_FILES for new signing inputs.
If signing behavior changes, stop and requalify the affected products.
Record the collection revision in commit and product source in
product.product_commit. Keep the receipts with the release record.

Linux and Windows target x86_64. The macOS job requires retain=true because it
transfers both DMGs using same-run artifacts. Do not start it before artifact
exposure is approved. Only a first-attempt pair with matching BuildIDs may
enter universal assembly. Both architectures use production optimization,
the Daylight MAR pair and Xcode 27.2 (27B52). The native setup adaptation
comes from Floorp-Signing-Validation 0138f41874be82cced0b0e8932dd5849b2f57c99.
Qualify both slices and the initial entitlement set before signing.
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
credentials. For the first macOS Daylight release, omit the managed browser
passkey entitlement and its application identifier. Reject embedded profiles
and check the signed entitlements on both slices before packaging and again
on the mounted, notarized DMG. Keep the app ID app.floorp.FloorpDaylight.
Gecko falls back to its built-in WebAuthn implementation. Disclose that
Apple platform passkeys are unavailable before users install the preview.
Test a USB security key and password login separately on disposable accounts.

After Apple approves the capability, restore the two keys from the production
template for DV2U35YBHT.app.floorp.FloorpDaylight, require a matching unexpired
Developer ID profile, and update the signed checks in the same reviewed change.
Verify a signed upgrade and platform passkey registration and login before rollout.
Never use Stable's profile or enable the feature based on secret availability.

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

## Fortnightly Daylight prereleases

The daily 06:37 UTC schedule waits at least 336 hours from the most recent
immutable Daylight publication. A delayed release starts a new interval.
There is no catch-up burst. The first eligible check after the December 19,
2026 release is January 2, 2027 at 15:37 JST. GitHub may delay scheduled jobs.
A manual run only reports timing and whether a plan is due.

1. Use the approved build, OS signing and private MAR procedures above.
   Leave the signing repository disabled outside its authorized window.
   Keep the independent verification results private. Confirm the native QA
   and signing receipts for this exact revision. Never use the unsigned MARs.
2. Prepare a draft prerelease in Floorp-Projects/Floorp at the full main
   commit SHA. Use a new tag like `v12.21.6-daylight.2` and title
   `Floorp Daylight 12.21.6-daylight.2`. Include platform restrictions,
   update availability and installation guidance in the notes. Upload exactly
   the Windows installer, universal DMG, Linux x64 archive and three signed
   full MARs using the existing Daylight filenames. Leave the tag uncreated.
3. With draft access run `python3 -I .github/daylight/fortnight.py --prepare DRAFT_ID`
   using the numeric draft ID. Compare all six sizes and SHA-256 digests with
   the independently verified local outputs, check the commit and review the
   notes. The command snapshots GitHub metadata and cannot establish signer
   authenticity. Replace `.github/daylight/publication.json` with the JSON
   in a reviewed PR. Merging this exact plan into protected main authorizes
   scheduled publication. Do not edit the draft after approval.
4. Monitor **Daylight fortnightly prerelease**. A due interval without a fresh
   plan fails the check. A queued Stable job, changed main, existing tag, draft
   drift or failed download blocks promotion. Fix the cause and let the next
   schedule recheck. A consumed plan cannot publish again. The workflow
   verifies the public tag, release and Latest after publication. GitHub has
   no atomic lock across release edits and publication. If the final check
   fails, inspect the live tag and assets before taking any action. The next
   check revalidates the public release against the consumed plan, including
   notes, assets and tag, without repeating the write. It checks current Latest
   but cannot reconstruct an interrupted run’s pre-publication Stable snapshot.
5. Disable this workflow to pause and check for an in-flight job. Withhold
   promotion by reverting the plan to `{}`. An immutable public release
   cannot be patched in place. Escalate incidents to the release owner and
   prepare a reviewed successor. Keep Stable and the five update feeds intact.

This schedule publishes prepared releases only. It has no signing secrets,
build dispatch, feed write or Starlight job. It does not follow Firefox patch
events. Never enable update offers through this workflow.
