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
would change. Manual dispatch is read-only apart from a preview artifact.

For a valid newer major the scheduled workflow reproduces the exact handoff,
then creates one draft pull request that changes only `beta.json`. The bot
branch is unique to that major. It is not force-updated after review, and a
closed unmerged proposal for the same major is not repeated automatically;
reopen it or create a replacement manually after review. If automation stops
after opening the draft but before starting its checks, a later protected
schedule validates that the same-repository draft head is still a bot commit
containing only the reviewed lock change over a trusted main ancestor. It
resumes only a missing check dispatch for that exact head and never pushes to
the existing branch. The repository must
allow GitHub Actions to create pull requests. Token-created pull requests do
not start workflows, so the proposal job has the narrowly scoped `actions`,
`contents` and `pull-requests` permissions needed to push the branch, open
the draft and dispatch `daylight-os-tests.yml` on it. The observe job only
needs contents read. If bot pull requests are disabled, use the uploaded
proposal artifact and open the draft manually.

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

The private signer interface is intentionally stable: `candidate.json`, the
candidate-metadata object shape and the files enumerated by `SIGNING_FILES`
keep their existing schema and baseline semantics. The Beta lock is already
bound through the reviewed product commit. No verifier re-pin is required for
the files in `SIGNING_FILES` because this change does not edit them. A private
verifier with its own digest allowlist for build or packaging helpers must
re-pin those helpers once when integrating this automation, and thereafter
whenever a reviewed helper changes. A verifier that parses MAR product text
must accept the exact Gecko version in the reviewed `beta.json` instead of
hard-coding `163.0`; that is a data re-pin, not a signer schema change.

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

Use a separate Environment named `daylight-update-feed` for automatic updater
publication and restrict it to protected `main`. Do not add required reviewers
when offers are meant to publish automatically; protected-main review and the
signed-release approval are the human authorization boundary. GitHub App
workload federation is currently a GitHub public preview. If it is unavailable
or cannot be restricted exactly, leave updater publication disabled rather than
substituting a long-lived token. Create a private organization GitHub App with
Contents read and write, install it only on `Floorp-Projects/Floorp-Updates`
and store its client ID as the Environment secret `DAYLIGHT_UPDATES_CLIENT_ID`.
Configure Actions OIDC trust only for repository `Floorp-Projects/Floorp`,
ref `refs/heads/main`, `ref_protected` `true`, workflow_ref
`Floorp-Projects/Floorp/.github/workflows/daylight-deliver.yml@refs/heads/main`,
selected event `schedule` and Environment `daylight-update-feed`. The workflow
mints a short-lived installation token with `id-token: write` and requests only
Contents write; no App private key or long-lived updater token is placed on the
runner. The App must be allowed to push `main` under the Floorp-Updates branch
protection rules. It needs no Floorp repository, package, workflow or secret
access. Never place signing or receipt secrets in this environment. Without the
App configuration the approved prerelease remains valid but updater publication
fails closed and must not be bypassed manually. Activation does not backfill
older prereleases. The feed command requires a fresh
`floorp-daylight-delivery-record-v1` artifact as the independent approved
binding for per-platform build metadata. The first automatic population is
the next approved prerelease, or recovery for a release still inside its
24-hour record window.

The protected-main delivery workflow exposes the lookup `update_recovery`
output, exposes publication success only after `delivery.py publish` completes,
runs the Daylight Python suite in a separate check job without updater or
signing credentials and then runs the `feed` delivery command in
`daylight-update-feed` with only the source repository Actions/Contents read
permissions, OIDC token issuance for the dedicated writer App, `GH_TOKEN` and
the minted writer token. Allow up to 35 minutes for the write and public
deployment proof. Do not execute editable tests in the same job as the write
token. The feed job remains in the existing protected-main, first-attempt
scheduled delivery path with no manual dispatch. The command itself rechecks
that repository, ref, protection, event, attempt and workflow identity before
using the token. It runs after a successful initial publication and whenever
lookup reports update recovery.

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
   exact matching draft and verifies the six uploads by download before
   publication as a non-Latest prerelease. The separate `publish_updates` job
   reads the same independent delivery record after the immutable release check
   and publishes only verified compatible offers: Windows x86_64,
   Linux x86_64, and both macOS architectures using the universal MAR. It
   does not write Linux aarch64 because the candidate has no compatible
   Linux aarch64 MAR. Every offer binds the approved tag, machine version in
   `appVersion2`, per-platform `buildID` and UUIDv7 `buildID2`, Gecko
   `appVersion`/`platformVersion`, display version, details URL, complete MAR
   URL, byte size and SHA-512 hash. The writer rejects stale, conflicting or
   foreign non-empty feeds, retries only by reapplying the approved bytes to current
   `Floorp-Updates` main, preserves other channels, defers while any Stable
   package or publication workflow is active, requires the workflow revision
   to remain current main and then requires exact public XML bytes. Check the
   immutable public release, Stable Latest and the four published endpoint
   hashes after delivery.

To pause, disable both scheduled workflows and inspect any in-flight jobs.
Withhold signatures while investigating. An interrupted build, expired input
or rejected signature needs operator review. Do not delete runs or rerun
signing to bypass the reservation. For a transient delivery error leave the
verified draft intact for the next poll. Empty starter assets or conflicting
bytes need operator inspection. Stop delivery before correcting a failed
upload. Never overwrite an asset or retry signing. The writer saves a two-day
Actions record containing only the approved release metadata, notes hash and
file inventory before publishing. During the first 24 hours, polls compare the public release to that independent
record, including after a lost PATCH response. The record also carries the
exact approved update-feed XML. Feed publication is idempotent: matching
endpoints are a no-op, older compatible endpoints are replaced, and a newer
or same-version conflicting endpoint stops the job for inspection. A push
race is retried against the newest main without overwriting Stable or other
unrelated changes. Recovery polls first compare the public endpoint bytes and
skip the credentialed feed job once all four already match. Defer edits to
notes for that window. Later polls permit a new cycle without freezing old
notes. They cannot recreate an interrupted pre-publication Stable snapshot.
For manual recovery disable both workflows, clear the opt-in variable and
use the reviewed procedure below with a fresh candidate after resolving any
pending requests or drafts. Never replace an immutable release.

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
Until `daylight-update-feed` is configured, keep the five Daylight feeds empty.
Once enabled, automation writes only the four routes backed by verified assets
and never invents Linux aarch64 coverage.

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
   writes to the approved-prerelease delivery controller.

This schedule publishes prepared releases only. It has no signing secrets,
build dispatch, feed write or Starlight job. It does not follow Firefox patch
events. Never use this manual publication workflow to enable update offers.
