# Daylight OS signing

## Firefox Beta major upgrades

Daylight owns `.github/daylight/beta.json`, an exact Gecko source lock with
the Firefox version, Beta display version, Mozilla commit and tree, and the
combined source tree. The checked-in baseline remains Firefox `163.0b5`.
The existing Runtime revision represents the reviewed Floorp delta against
the Mozilla base recorded in `beta.py`; keep those two base revisions paired.
Stable, `floorp-runtime.lock.json`, daily Runtime adoption and browser update
feeds are independent and are never repointed by this track.

Every Tuesday at 03:21 UTC, `daylight-beta.yml` reads Mozilla's beta ref and
resolves both version files at that immutable commit. It ignores later betas
of the current major and rejects a downgrade. A newer major is composed in a
temporary Git object repository as a three-way merge of the exact Mozilla
base, the pinned Runtime delta and the exact Beta tree. The job executes no
upstream code, removes GitHub credentials from Git object reads, refuses
merge conflicts, and stops if Runtime `.github` controls or `.gitmodules`
would change.

For a valid newer major the protected schedule reproduces the exact handoff
and recomputes the pinned Git composition with `beta.py verify` before any
branch or pull-request creation. Before upload, the observe job runs the Daylight unit,
shell-syntax and macOS fixture checks on the exact simulated lock in the
immutable protected checkout. These protected read-only checks are the
automatic supplemental preview. A dispatch ref is only a mutable branch or tag
and can move after validation, so automation never uses `workflow_dispatch`
against the proposal branch or executes selection or verification code from it.
Manual dispatch of `daylight-beta.yml` remains read-only apart from its preview
artifact, and manual `workflow_dispatch` check runs are non-qualifying
previews. Only the scheduled path opens a same-repository draft.

The bot branch is unique to that major. It is not force-updated after review,
and a closed unmerged proposal for the same major is not repeated automatically;
reopen it or create a replacement manually after review. If automation stops
after opening the draft, a later protected schedule only revalidates that the
same-repository draft head is still a bot commit containing only the reviewed
lock change over a trusted main ancestor. It never pushes, rewrites or
dispatches for the existing branch, even when no preview exists. The repository
must allow GitHub Actions to create pull requests. Token-created pull requests
do create `pull_request` opened, synchronize and reopened workflow runs, but
those runs require approval by a user with write access before they execute.
That approval is explicit and never automatic. Qualifying evidence is the real
approved PR evidence and separate `merge_group` evidence. The proposal job has
only the narrow `contents` and `pull-requests` writes needed to create the
branch and draft; it has no Actions write permission. The observe job only
needs contents read.

Branch existence uses an exact ref query that distinguishes confirmed absence
from transport or malformed responses. Creation uses a creation-only lease and
accepts only `git push --porcelain` proof of a new ref, so an up-to-date
same-commit race cannot adopt an orphan. GitHub branch, pull-request and
listing operations are still not atomic: a concurrent writer can create the
branch or close or move a pull request after validation. Those cases fail
closed or require manual review; a partial orphan is never overwritten or
adopted. If bot pull requests are disabled, use the uploaded proposal artifact
and open the draft manually.

The pull-request check recomputes the proposed combined tree without running
that source. When the lock file is first introduced, the same check validates
and recomposes the reviewed `163.0b5` baseline; an unchanged lock is accepted
without another network lookup. Before merging, inspect upstream updater,
signing and packaging changes and confirm private verifier compatibility. A
proposal never requests signing or publication. Do not merge a lock change
while a Daylight build, signing request or publication is pending; the existing
producer and signing revision checks reject Daylight control changes after a
candidate run starts.

After approval on protected main, the existing automatic fortnightly cycle is
unchanged. Windows and Linux builds, both macOS slices and universal assembly
all call `beta.py apply` in their disposable Runtime checkouts. This verifies
the exact combined tree before patching and writes matching upstream metadata
only in that checkout. The same reviewed lock determines application version
checks, injected Daylight metadata, MAR product version strings and MAR header
validation. Native compilation, OS signing, full-MAR approval, channel gates,
health checks and publication review remain mandatory.

The private signer interface keeps the existing `candidate.json` contract and
the `floorp-daylight-mar-v1` approval envelope. The files enumerated by
`SIGNING_FILES` are unchanged, but the candidate-metadata object is not: each
source entry in `candidate-metadata.json` now also carries `geckoVersion`,
`displayVersion` and `buildID2`. Those fields are part of the metadata bytes
whose digest is bound into the approval request. Before activation, check any
private verifier that requires exact metadata fields or pins build or packaging
helpers, and re-pin it where necessary. Do not assume verifier compatibility
from the unchanged signing files. A verifier that parses MAR product text must
accept the exact Gecko version in the reviewed `beta.json` instead of
hard-coding `163.0`.

Production builds use the reviewed commit and tree, never the moving beta
branch or a `daily-N` Runtime release. Git 2.38 or newer is required for the
local object composition check. The disposable checkout must reproduce the
combined tree before patching. A newer major still requires native
qualification on Windows, Linux and both macOS architectures before signing.

## Scheduled build, signing and delivery

Set up once on protected main. Leave publication.json empty. Use a
main-branch-only Environment named `daylight-receipts`. Store the dedicated
private repository name without owner, its reviewed 40-character main revision
and the client ID of a private organization GitHub App as `DAYLIGHT_RECEIPT_REPO`,
`DAYLIGHT_RECEIPT_REVISION` and `DAYLIGHT_RECEIPT_CLIENT` respectively.
Use an App installed only on the signer with Checks read and no write grants.
Configure Actions OIDC trust only for this repository, protected main,
daylight-receipts and the scheduled daylight-cycle and daylight-deliver
workflows. The pinned token action requests a temporary reader with no App
private key on the runner.
Keep signing material on the private executor. Restrict its write access to
authorized signers, audit all refs, and allow only local actions with the
member-dispatched signing workflow. Verify the executor revision, reader,
SignPath capacity for Stable emergencies, and permissions before activation.
Set the Floorp repository variable `DAYLIGHT_CYCLE_EXECUTOR` last to the
lowercase SHA-256 of the revision string without a newline. With the variable
absent the reviewed-draft schedule below remains in effect.

Use a separate Environment named `daylight-update-feed` for post-publication
proof and restrict it to protected `main`. Do not add required reviewers when
offers are meant to publish automatically; protected-main review and the
signed-release approval are the human authorization boundary. The handoff is
keyless. An approved automatic prerelease carries an immutable public
`daylight-update-feed.json` asset. After immutable publication, the workflow
proves the exact public bytes by uploading raw JSON as
`daylight-feed-proof-v1-<numeric-release-id>.json` with
`actions/upload-artifact` v7.0.2 pinned to full commit
`cf430e030ddbb5b0abf93d22962f4752f3646cd9` and `archive: false`. The pinned
action contract states that `archive: false` uploads one file as-is, uses the
file basename as the artifact name and returns an `artifact-digest` SHA-256
output as 64 lowercase hexadecimal digits; the REST artifact metadata represents
the same digest as `sha256:<hex>`. The workflow compares that output with the
independently computed JSON SHA-256. A consumer must trust this artifact
metadata only after independently confirming the successful protected first
scheduled producer run, the exact trusted workflow and repository identities,
a non-expired artifact and its digest. It must also validate the public immutable
release and feed bytes with its own token before writing. Floorp never writes
repository content directly to Floorp-Updates; the only cross-repo mutation
is the fixed dispatch signal below.

Do not configure `DAYLIGHT_UPDATES_CLIENT_ID`, an updater writer GitHub App,
App private key, extra OIDC trust or a long-lived Floorp-Updates writer token.
None is used. For low-latency discovery, the separate **Signal approved
Daylight update feed** workflow starts after `Deliver approved Daylight
prerelease` completes and proceeds only for a trusted successful run. It has no
checkout and downloads neither product nor proof bytes. It first verifies
the completed run's schedule event, success, first attempt, protected-main
context, workflow ID `461347241` and path, trusted Floorp repository and
head repository IDs `437505831`, and then uses only `GITHUB_TOKEN` Actions
read access to verify exactly one matching non-expired proof artifact on that
same run. Idle successful runs and runs without proof are skipped. Only after
that verification does a separate job make one fixed HTTPS GitHub REST POST to
`/repos/Floorp-Projects/Floorp-Updates/actions/workflows/daylight-updates.yml/dispatches`
with body `{"ref":"main"}` and no inputs, using the existing Stable repository
secret `UPDATE_SERVER_TOKEN` solely as a GitHub API bearer token. The existing
token must retain permission to dispatch that one workflow in Floorp-Updates.
The token is never sent to the consumer checkout or printed. Before activation,
confirm in repository settings that the exact secret name `UPDATE_SERVER_TOKEN`
is present without exposing its value. GitHub Actions cannot safely enumerate
repository secret metadata from this least-privilege workflow, so the dispatch
step checks only that the secret is non-empty immediately before that single use. A missing
or denied token fails the separate signal workflow with an actionable error;
the release proof remains valid, no backfill is attempted and the independent
scheduled proof/recovery path remains intact. Never place signing or receipt
secrets in `daylight-update-feed`.

The protected-main delivery workflow exposes the lookup `update_recovery` and
unambiguous `proof_state` outputs, exposes publication success only after
`delivery.py publish` completes, runs the Daylight Python suite in a separate
check job without updater or signing credentials and then runs the `proof`
command in `daylight-update-feed` with only source-repository Actions/Contents
read permissions and `GH_TOKEN`. The command rechecks repository, ref,
protection, event, attempt, workflow identity, current main and Stable
inactivity. It reconciles the independent delivery record, validates the
immutable public release and mandatory seventh asset, distinguishes a missing,
expired or current trusted proof, rejects conflicting or duplicate trusted
proofs and ignores artifacts from untrusted or unsuccessful runs. Only after
an unauthenticated public download of `daylight-update-feed.json` exactly
matches the approved canonical bytes does it write those same bytes for
artifact upload. A current proof is a no-op. Six-only historical or manual releases are
not backfilled. Do not execute editable tests in the same job as the proof
artifact upload. Allow up to 35 minutes for reconciliation, public verification
and upload. Recovery remains inside the 24-hour record window.

Use a main-branch-only Environment named `daylight-signpath-approval` with
required reviewers drawn from the authorized maintainers and self-review
allowed. Store an interactive SignPath API token owned by a trusted approver as
the Environment secret `SIGNPATH_APPROVER_TOKEN`. The token owner is recorded
as the SignPath approver, so it must be a SignPath Approver for the signing
policy; keep the SignPath approval policy enabled with one required approval.
The CI token `SIGNPATH_API_TOKEN` submits requests and downloads signed
artifacts; it is not the approver token.
The Windows workflow submits Core with `wait-for-completion: false`, then
pauses once at the Environment gate. The approval job calls SignPath `Approve`
for Core once the request is waiting, waits for and downloads the signed Core,
assembles and submits the installer, and then calls SignPath `Approve` for the
installer without a second Environment gate. Before each `Approve`, the helper
verifies that the request's origin build URL matches the current GitHub
Actions run and that the uploaded artifact ID belongs to that run with the
expected name. Reviewers match the project, policy, configuration, protected
main commit, run and artifact ID shown in the Core request summary before
approving; the installer request is inspected and approved in the same job
after Core is signed.

1. **Prepare fortnightly Daylight** checks daily at 06:37 UTC. Manual dispatch
   reports timing only. The first scheduled run at least 336 hours after
   publication reserves one attempt after checking receipt access and Stable
   activity. It increments the Daylight sequence or starts at one on a newer
   package version. Build inputs, including both Mac slices, come from one
   protected revision and run. Runtime and Gecko remain pinned until reviewed.
2. Check the scheduled caller, run, revision, artifact ID and Daylight selector
   on the Core SignPath request summary. Approve the single Windows deployment
   in `daylight-signpath-approval`; the job calls SignPath Approve for Core,
   waits, assembles and submits the installer, then calls SignPath Approve for
   the installer without a second gate. The installer request appears only
   after Core is signed and is inspected in the same job. The macOS job signs
   and notarizes independently. The candidate requires the Windows installation
   check and verified OS outputs.
3. Check the successful run and its candidate in the summary. For the three
   MAR signatures an authorized member copies the two summary lines to the
   private main signing form (request, approval) once. The approval binds the
   previous release, version, source revision, run, ZIP, metadata, all six
   file hashes and three MAR signing digests. Never post the response.
4. **Deliver approved Daylight prerelease** polls at minute 17 every two
   hours UTC. Allow at least one poll before the one-day artifacts expire.
   It verifies the private receipt and all three signatures, resumes only an
   exact matching draft and binds the canonical release feed to the numeric
   draft ID, target commit, actual signed MAR sizes/digests and exact approved
   `update_feed.build` result. It uploads `daylight-update-feed.json` as the
   seventh asset before publication, rejects any unexpected asset and verifies
   all seven uploads by download before publication as a non-Latest prerelease.
   The separate `publish_proof` job rereads the same independent delivery
   record after the immutable release check, verifies the public asset bytes
   and publishes only the raw proof artifact described above. It does not use
   a Floorp-Updates writer. The companion consumer independently validates the
   public release, proof run and artifact metadata before writing only verified
   compatible offers: Windows x86_64, Linux x86_64, and both macOS
   architectures using the universal MAR. Every offer binds the approved tag,
   machine version in `appVersion2`, per-platform `buildID` and UUIDv7
   `buildID2`, Gecko `appVersion`/`platformVersion`, display version, details
   URL, complete MAR URL, byte size and SHA-512 hash. It must not invent Linux
   aarch64 coverage. The proof command defers while any Stable package or publication
   workflow is active and requires the workflow revision to remain current
   main. Check the immutable public release, Stable Latest, exact proof digest
   and signal workflow outcome after delivery.

To pause, disable both scheduled workflows and inspect any in-flight jobs.
Withhold signatures while investigating. An interrupted build, expired input
or rejected signature needs operator review. Do not delete runs or rerun
signing to bypass the reservation. For a transient delivery error leave the
verified draft intact for the next poll. Empty starter assets or conflicting
bytes need operator inspection. Stop delivery before correcting a failed
upload. Never overwrite an asset or retry signing. The producer saves a two-day
Actions record containing only the approved release metadata, notes hash,
file inventory and exact approved update-feed object before publishing. During
the first 24 hours, polls compare the public release to that independent
record, including after a lost PATCH response. Proof recovery is idempotent:
`proof_state=missing` and `proof_state=expired` are reported distinctly, a
current exact trusted proof is a no-op, and a six-only historical or manual
release is never backfilled. Conflicting, duplicate or wrong-origin proof
metadata fails closed for inspection. Defer edits to notes for that window.
Later polls permit a new cycle without freezing old notes. They cannot
recreate an interrupted pre-publication Stable snapshot. For manual recovery
disable both workflows, clear the opt-in variable and use the reviewed
procedure below with a fresh candidate after resolving any pending requests or
drafts. Never replace an immutable release.

## Manual fallback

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
daylight-windows-core to `daylight-core-signing` and, after Core is signed,
daylight-windows-installer to `daylight-stub-signing`. The shared policy
accepts other workflows too. The Windows signing run pauses once at the
`daylight-signpath-approval` Environment. Before approving, match the protected
Floorp-Projects/Floorp main commit, daylight-os-signing.yml dispatch, run ID
and uploaded artifact ID shown in the Core request summary to the corresponding
GitHub Actions step. Approving the deployment lets the same job call SignPath
Approve and wait for Core, assemble and submit the installer, then call SignPath
Approve and wait for the installer, and download the signed artifacts. The
helper verifies each request's build URL and artifact ID against this run
before calling SignPath Approve. Never
rename the Daylight product to match Stable. The macOS steps reuse the
Developer ID certificate and notary credentials. For the first macOS Daylight
release, omit the managed browser passkey entitlement and its application
identifier. Reject embedded profiles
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
Until the companion consumer validates a public release proof, keep the five
Daylight feeds empty. Once enabled, that consumer writes only the four routes
backed by verified assets and never invents Linux aarch64 coverage. The Floorp
producer itself performs no feed write.

## Full update input

Use the same protected Floorp commit and Daylight sequence for all three
builds. Keep the public artifact hold in mind for every retained build.
Windows and macOS must finish the separate signing workflow successfully.
The macOS companion tree is taken from the verified mounted, stapled DMG.
After universal macOS repacking, `Contents/Resources` keeps the update identity
as loose files, not as entries in either omnijar: `application.ini`,
`daylight-version.json`, `browser/buildid2`, and
`noraneko-candidate/resource/modules/NoranekoConstants.sys.mjs`. The producer
requires the same loose-file contract in the pre-MAR product trees and in all
three MARs. It recognizes only the exact bounded generated constants module as
data, never by executing or importing artifact JavaScript; `version2` must equal
`machineVersion` and `buildID2` must equal the per-platform UUIDv7. MAR metadata
members are selectively decompressed with fixed compressed-size, plaintext-size
and LZMA-memory limits: at most 4096 compressed or plaintext bytes per metadata
member, at most 1024 bytes for the generated constants module, and a 16 MiB
LZMA decoder-memory cap.
The Linux build supplies the matching host mar tool and packaging scripts.
Rebuild precomplete after injecting Floorp so future updates remove old files.

Select the mar target in the candidate workflow. Supply installer artifact ID
and ZIP SHA-256 as ID:SHA256 for daylight-windows-signed, daylight-macos-signed
and daylight-linux-unsigned. The companion files must belong to those exact
runs. API access is confined to collection. The packaging step requires all
three products to use the same Daylight version. No key is available there.
The result contains three final installers, three unsigned full MARs and
candidate-metadata.json. The metadata records each product's machineVersion,
BuildID, buildID2, Gecko version and display version; all three machine
versions must match. Record its ZIP ID and digest for the private Daylight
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
   prepare a reviewed successor. Keep Stable intact and leave updater feed
   writes to the independently validated Floorp-Updates consumer.

This schedule publishes prepared releases only. It has no signing secrets,
build dispatch, feed write or Starlight job. It does not follow Firefox patch
events. Never use this manual publication workflow to enable update offers.
