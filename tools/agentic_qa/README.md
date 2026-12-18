<!-- SPDX-License-Identifier: MPL-2.0 -->

# Floorp Agentic QA runbook

The gate is **off by default**. Use a trial to verify the adapters, then
shadow an actual PR or release. A passing trial never authorizes a merge or
publication. Keep the Firefox product cohort, native Runtime checks,
browser integration, signing, bundle validation and release approvals enabled.

## Working on a feature

1. Read the [author Skill](../../.agents/skills/floorp-qa-create/SKILL.md).
   Start with the affected user journey and its failure modes. Review callers,
   shared state, persistence, recovery, profile upgrades and ordinary browsing.
2. Add a mandatory case for a new feature. Use the
   [sidebar example](../../browser-features/chrome/common/panel-sidebar/_qa/cases.yaml)
   or [common matrix](../../_qa/cases.yaml). Keep `area.id` stable across
   files. Record every omitted target and reason. Reproduce reported defects
   with the affected case and add a deterministic regression test where feasible.
3. Stage new matrix files. Run the following commands from the root using Python
   3.12 and Node.js for the browser script test. The validation CLI reads
   tracked files, including staged additions.

```sh
python3 -m pip install --only-binary=:all: PyYAML==6.0.3
python3 -B tools/agentic_qa/cases.py
python3 -B -m unittest discover -s tools/agentic_qa -v
deno task test:host
deno task test:smoke
```

The schema in [cases.py](cases.py) uses the area/items convention of
[#3213](https://github.com/Floorp-Projects/Floorp/pull/3213). It adds explicit
targets, modes, fixture, requirements and a closed action vocabulary. The
protected controller checks tracked spec references and common coverage.
Changes inside an existing feature need semantic review, including new user
behavior not detectable from an entry point. Only complete, simple prose
patches outside referenced specs qualify for exemption. The exemption
artifact records why. An ambiguous change goes to QA.

### Reproduce a restore failure

`panel-sidebar.restored-tabs` runs on both PR and Stable targets. In a clean
profile, enable vertical tabs, toggle the Floorp panel sidebar, then open
and close an ordinary tab. Open one marked page, open and close a second
one and leave a third selected. Quit normally with session restore enabled.
Restart the same profile without setting the layout again. Check the order,
visibility and selection of the two surviving pages. The closed page must
stay closed. Switch to the previous tab and back with the sidebar present.
Keep the existing workspace backup and session tests in the comparison.

The host checks the current history entry of each open tab in the saved
session. Closed windows and old history cannot satisfy the check. After
the second quit it compares the SHA-256 of the consumed session with the
first clean file. The same checks apply to `common.session` and the
previous-Stable profile in `common.upgrade`. Preserve both launch records
and screenshots. Never upload the profile.

The navigation check waits for the selected tab to settle. Startup may
have replaced the tab that WebDriver originally attached to. Bind to the
selected browser's handle without moving focus, then check its visible
document. A missing or stale handle stops the case before navigation.
The runner navigates to **First** once, clicks the
visible link once and waits for **Last** to render. The selected tab must
still be the same. Its URL, the WebDriver URL and both ordered HTTP
receipts must match. A driver error blocks the result. During the first
navigation, `navigate-no-request`, `navigate-first-request` and
`navigate-unexpected-requests` describe what the loopback handler saw
when the command failed. These labels do not establish the cause. Never
include the raw driver message. Keep the original evidence even if a
fresh run later succeeds.

### Back up immediately after navigation

In [H-24](../../browser-features/chrome/common/workspaces/test/workspacesBackupQaG4TabContent.test.ts),
the current URL could already show **Last** while the stored history still
pointed to **First**. Reopening that backup loaded the previous page. Run
`deno task test --near browser-features/chrome/common/workspaces/test/workspacesBackupQaG4TabContent.test.ts`
to check the saved file, the reopened page and its Back entry. H-25 verifies
that a cancelled history flush aborts capture. Keep the separate 500-tab
performance and privacy checks.

The [PR case](../../browser-features/chrome/common/workspaces/_qa/cases.yaml)
uses **Settings → Backup → Back up now** with Workspaces off. It primes
only the first history entry, follows a real link, and checks the cached
history again before switching to Settings. If the parent already knows the
second entry, block the attempt. A late native update can still race the
click, so this does not prove which component flushed history.
Allow at most five seconds between the two clicks, well within the usual
15-second SessionStore update interval. A longer delay leaves the case
blocked even if the history happens to match. Check the page and Settings
screenshots, the elapsed time, both ordered entries in the displayed file
and the current index of 2. Compare the file's SHA-256 before and after a
clean quit. The log uses synthetic position labels only.

For `workspaces.upgrade-workspace-backup`, run
`python3 -B tools/agentic_qa/local_pages.py` from the trusted checkout on
the tester's machine. Open the two printed loopback addresses in different
workspaces of a disposable previous-Stable profile. Keep the server running
across upgrades and restarts. Follow the matrix to check **Reopen tabs** in
the signed candidate after disabling Workspaces. The operator must confirm
readable labels and the selected page through Back and Forward. Save the
required observation and screenshot, then stop the server with Ctrl+C.
The published v12.21.5 Linux x64 build reopened the earlier page in a
separate immediate-save reproduction. Record this as a regression when
reviewing Stable changes. A signed candidate can also exercise
`recent-backup` as an audited automatic delta on fresh profiles. Only the
manual case covers the upgraded, two-workspace profile and visual checks.

### Check cancellation in Web Apps

`pwa.cancel-removal` starts the installed browser with launcher management
disabled and two synthetic records for one URL in separate containers.
Open Settings. If the sidebar is collapsed, use **Open navigation** before
selecting Web Apps. Inspect the removal prompt for QA Blue App and choose
Cancel. Reopen Web Apps. Record the navigation path, viewport width in CSS
pixels, and distinct screenshots of the prompt and the reopened list.
Both entries must still be
visible and the store must be byte-identical after shutdown. No native
application is installed or removed. For successful edits, rejected writes
and delayed list responses, keep the separate Settings integration tests
using the synthetic bridge.

## Flows and trust boundaries

| Stage | Evidence and decision |
| --- | --- |
| PR build | [PR QA candidate](../../.github/workflows/pr_qa_candidate.yml) reuses unsigned packaging on the exact head and checks locked public Runtime bytes. The existing Firefox cohort builds a different revision and remains independent. |
| PR audit | Use the protected [audit Skill](../../.agents/skills/floorp-qa-audit/SKILL.md) and require the latest dedicated result for this PR and SHA. Require a signed Mira QA audit. No generic review fallback. |
| PR intake | [Protected workflow](../../.github/workflows/agentic_qa_pr.yml) checks GitHub association, workflow revision, run, attempt, head, current base and installer metadata. Merge revisions require the current base and head as the two parents in order. For a missing fork association, also require GitHub's PR merge ref and live fork identity. Check main directly at intake and every evidence recheck. If the PR and run both report the common ancestor, require a linked same-repository run, the exact current PR merge ref and SHA, a verified GitHub comparison and the current parents. Bind all three revisions through the final status. Preserve an outdated run and build a fresh candidate against current main. |
| Stable | Revalidate the production v2 bundle after all five native verifications. Match original installer IDs, bytes and identities. Compare with the previous published Stable. Separate Devin sessions add differential cases and audit the complete set. Alpha and validation-only runs are excluded. |
| Execution | The [Ubuntu controller](../../.github/workflows/agentic_qa.yml) fixes all applicable cases, including the common minimum. ACP orders the batch and may add one exploratory sequence of up to four operations from affected automated cases on that target. Each [product runner](../../.github/workflows/agentic_qa_product.yml) checks plan and ZIP digests before launch. The [execution Skill](../../.agents/skills/floorp-qa-run/SKILL.md) cannot change expectations or issue arbitrary operations. |
| Decision | CI reconstructs mandatory coverage and operation sequences, checks screenshots, shutdown and identity, then sends verified structured observations to ACP for cross-platform findings. Findings stop promotion. CI rechecks GitHub provenance, latest status and head. The enforcing PR status additionally requires personal evidence review. Only the separate status writer gets statuses write access. |

The draft [#3278](https://github.com/Floorp-Projects/Floorp/pull/3278)
preflight supplied the metadata and ZIP checks. The protected checkout at
`4a242617` did not contain that draft or the old Skills.
[#3274](https://github.com/Floorp-Projects/Floorp/pull/3274) removed the old
FDH and QA workflows. This change retains that decision and reuses the
app-shim Marionette host, QA3 session decoder and release verifier.
The [runner probe](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe)
established ACP feasibility. Immutable artifact batches avoid polling mutable
commit statuses for individual keystrokes, limit cost and keep credentials
off the product machines. Interaction uses WebDriver and chrome commands.
The upgrade test opens a synthetic previous-version profile with the candidate.
It does not establish MAR delivery, DEB, PPA or Portable coverage.

## Trial, shadow, enforcement

1. On a same-repository PR targeting main, include `[QA trial]` in its title
   when opening or add the marker to an existing PR. A head update reruns the
   trial while the marker is present. Inspect the `pr-trial` artifacts for
   Linux x64, Windows x64 and macOS arm64, and `release-trial` for those plus
   Linux arm64 and macOS Intel. Release trials deliberately use published
   v12.21.4 and v12.21.5. To move that baseline, review both pinned tags.
   An Ubuntu job freezes one matrix per trial. A separate Ubuntu job rebuilds
   it and checks all returned observations and archive hashes. These jobs run
   unprivileged on the PR with no audit credentials. They exercise the same
   artifact handoff as the gate. They only cover automated cases. Inspect
   `manual_not_run` in the trial plan and the unexecuted cases in the
   Actions summary. The denominator includes these cases. Required manual
   cases remain pending in the real gate.
2. Before shadowing, protect main and restrict the GitHub Environment
   `agentic-qa-controller` to the selected branch `main`. Store
   `WINDSURF_API_KEY` only there. Use a dedicated service user with
   [Devin CLI access](https://docs.devin.ai/cli/enterprise/devin-auth).
   Check spend limits and the pinned CLI archive and binary hashes in
   [devin.py](devin.py). Verify ACP v1 selects `swe-2-flash-medium`.
   To rotate, provision a replacement, update the environment secret,
   verify a new shadow session, then revoke the previous key. On suspected
   exposure revoke immediately, stop shadow runs and inspect access history.
3. Deploy the [static QA policy](mira_policy.md), mira_worker.py, daylight_scope.py and
   mira_audit.py together from a reviewed revision on the trusted Mira host.
   Keep the Ed25519 key in the Mira service credential qa-signing.pem.
   Pin its public key on protected main. The isolated ACP worker never
   receives signing credentials. Rotate keys and policy together with CI.
   The worker assigns IDs to patches and specifications in each portion.
   The final synthesis checks the portion manifest against the reports.
   Each portion reports dotted assignment IDs such as `"1.1"`. Synthesis
   reports string portion numbers such as `"1"` and `"2"`, never dotted IDs.
   The ACP schema constrains passes and the worker independently checks
   exact membership. Missing, repeated or foreign IDs block a pass.
   The manifest records input distribution. It cannot establish that
   the model understood a change.
   After a reviewed policy update, redeliver the original synchronize
   event on the trusted host for the current HEAD. The latest valid receipt
   with this policy, base, HEAD and file inventory suppresses duplicate work,
   including Failed or Inconclusive outcomes. A stale policy cannot suppress
   a new audit. Do not replay to obtain a preferred verdict.
   In the single-process deployment, only after confirming the ACP
   incident is resolved and the queue is idle, a trusted host operator
   may create one empty file in the private service working directory
   at `qa-pending/retry-<PR>-<40-lowercase-head>-<review-id>`. Use the
   latest signed receipt for this exact comparison. Only a worker-generated
   timeout, unexpected EOF, transport failure or worker exit during a
   portion or synthesis with the no-prior-failure marker qualifies. Legacy
   receipts lack that guarantee. Record the incident and the review ID.
   The worker consumes the request as a persistent `.claimed` file. Keep it
   even if publication is ambiguous and inspect GitHub before intervening.
   Recovery adds a signed review citing the original and cannot be chained.
   Never remove audit history. A substantive failure requires a corrected PR.
   Each turn targets 97,000 serialized input characters plus shared context.
   A larger individual file still has to pass the original size checks.
   Up to 12 portions and one synthesis run serially. No input is truncated
   for admission. Trust the signed inventory for counts.
   On startup check the worker, verifier and policy SHA-256 values in
   the Mira journal against the LF Git blobs. Use a single process per
   persistent queue. Inspect stage, head, portion, size, duration and
   verdict without recording raw model output or authorization data.
   Transient reads get up to three attempts and model transport failures
   get up to two. Never retry malformed answers or completed verdicts.
   An ambiguous POST requires a new receipt lookup before
   delivery. After three queue failures the job moves to a .held file.
   Resolve the logged cause and check the latest receipt before replay.
   The webhook runs the audit separately from ordinary review. Only a
   signed Passed review from Floorp Review for this PR, base, head
   (including the case revision), policy and changed-file inventory
   qualifies. Linux controllers need OpenSSL 3. Re-run the PR build if
   the audit arrived late. Update the branch for a stale base or head.
   A static audit does not approve execution evidence or a release.
4. Set `AGENTIC_QA_MAINTAINERS` to `73892113` (Ryosuke-Asano).
   The comma-separated numeric ID format is unchanged. Only that pinned
   user may submit manual proof or approve QA evidence, even if other IDs
   are listed. Removing the pinned ID disables those confirmations.
   Set repository variables `AGENTIC_QA_PR` and `AGENTIC_QA_STABLE`
   independently to `shadow` when ready. Leave unset or `off` to disable.
   Shadow posts `Floorp / Agentic QA (shadow)` and preserves the existing
   release approval flow even on QA failure. A signed shadow run must be
   arranged as part of an authorized release. Do not dispatch a production
   release to test this change.
5. The unsigned PR process shares an account with its local recorder. Hashes
   establish byte consistency and provenance, but cannot establish that the
   process reported reality. Before enforcement, create a separate main-only
   Environment `agentic-qa-pr-evidence` with Ryosuke-Asano as the sole
   required reviewer, Prevent self-review off and no credentials. Verify the exact packages
   and evidence, reproducing the critical observations away from the PR
   runner. If confirmed, approve the deployment with only the 64-character
   fingerprint from the verification job summary in the approval comment.
   Verify it locally with `sha256sum verdict.json` from the same attempt's
   `qa-verdict-*` artifact. It covers the plan digest, result archive IDs
   and hashes, observations, manual proof and observer session. Ryosuke-Asano
   may also author the PR, run the workflow and test the package. These
   actions never substitute for explicit approval. The independent Mira
   audit and existing release approval requirements remain unchanged.
   CI rechecks archive availability, unchanged manual
   confirmations, audit, current base and head after the wait. Reject or
   leave blocked if verification outside the runner is unavailable.
6. Only after a permissions review and positive and negative live runs on
   all targets, obtain maintainer approval for `enforce`. For PRs verify the
   enforcing status on an actual head before adding `Floorp / Agentic QA`
   to Rulesets with the correct
   providers and scope. Exemptions must never require a missing reviewer
   status. Keep existing required checks. For Stable, `enforce` additionally
   requires an explicit pass for the exact assembled bundle before the
   existing installer and updater approval environments.

## Evidence, failures and recovery

- Open the Actions summary for the trial verifier or the collection step.
  Match the candidate SHA, plan digest, per-target package, BuildID and
  evidence ZIP. Times sum successful automatic cases in milliseconds.
  Manual confirmations and unresolved optional rows are separate. A trial
  or a collection summary by itself never grants approval.
- Keep the run URL, source SHA, build run and attempt, artifact IDs, hashes,
  actual version, BuildID and BuildID2. Inspect `qa-plan-*`, `qa-results-*`
  and `qa-verdict-*`. Missing, stale, duplicate, altered, blocked, cancelled
  or unconfirmed required rows cannot pass. Never combine attempts.
  Check each action log's case binding and screenshot hashes against its
  result. Match every boot to the intended artifact, including the old
  build used for an upgrade.
- Retention is seven days. Use only synthetic data. Do not archive profiles,
  raw browser exceptions, service credentials or signed URLs. Preserve
  redacted evidence for release records before expiry. Record failures by
  case, affected user action, expected and actual behavior and reproduction
  rate. Promote reproducible exploratory defects to a required local case.
  Optional uncertainty is reported separately. A product failure always stops.
- For a planned manual case or a Linux prelaunch display outage only, repeat the
  case on the exact package and architecture. Ryosuke-Asano
  posts an unedited **commit comment on the target SHA** with first line
  `floorp-qa-v1` and the following JSON on the next line. Use the per-case
  binding in the plan job summary. Record the actual observation (12–2048
  characters) and a small, redacted, base64 PNG at least 64 by 64. Use
  non-interlaced 8-bit RGB or grayscale, optionally with alpha. Commit
  comments are public. If safe evidence cannot fit, keep the case blocked.
  Supply all measured fields from the case, with their original types. For a
  manual criterion quote the exact criterion under measured.criterion and
  describe the actual observations separately. The personal approver must
  inspect the screenshot and narrative. Matching keys cannot establish the
  truth of a visual claim.
  Never substitute a manual result for a failure or partial observation.
  Linux display failures leave automated restore, backup and Web Apps
  cancellation cases blocked. Rerun on a working display to obtain the
  required build, session and file evidence.

Include the exact `target` and a `running` object with observed `version`,
`floorp_version`, `build_id`, `platform_id`, `build_id2`, `abi` and `sha256`.
Hash the PR artifact ZIP or the signed Stable installer before installation.
Use the launched product's app and platform BuildIDs, generated BuildID2 and
architecture (x86_64 or aarch64). Include a second object `previous_running`
for a previous-stable fixture. Show the build details in the contact sheet.
Missing identity or a different package blocks confirmation.

For keys listed in [CHECKPOINTS](contract.py), include a top-level
`stages` object with each named measurement from the actual run.
Include a top-level `views` object using the exact space-separated names
in `CHECKPOINT_VIEWS` as individual keys. Each value is a distinct base64
PNG crop from that transition. Label each crop with its step, including
revisits to the same screen. Keep the primary build contact sheet and
any history Back and Forward images separate. For the reset case include
integer `created_container` and
`saved_container` values. For two windows each array contains both ordered
page names followed by the selected page. For the upgrade, `after_reset`
lists remaining fixture pages. For uninstall the store arrays contain the
single remaining key, ID and container. Block if any observation is unavailable.
Ryosuke-Asano must compare the images, IDs, URLs and observations.

For `workspaces.reopen-layout`, keep the H-22/H-23 URL checks and verify
the actual packaged UI separately. Record source `group`, `source_label`
and `split` in strip order. Close all content tabs before reopening. In
`restored_urls`, use the four local page names in strip order only after
checking the exact URLs. Record all restored group labels and their
members, the split pair, and the visible and hidden tabs on collapse.
Record the expanded group label, members, strip and count before selecting
Left. Check both panes together, left to right, outside the group. Capture
a separate labeled PNG at each transition. Reject URL-only evidence,
substituted groups, hidden unrelated tabs and unpaired or reversed panes.

For `workspaces.container-history`, start the local fixture with
`python3 -B tools/agentic_qa/local_pages.py --container-profile`. Launch
the candidate with `-no-remote -profile <printed directory>`. Keep only
Settings open. Include `saved_sha256` and `reopened_sha256` in `stages`
for the printed record and the file selected for reopen. Compare the
container indicator, ordered history, navigation limits and selection
through both Back and Forward traversals. Remove only this new profile
after quitting. The fixture does not prove a successful restore.

For both `workspaces.reopen-recent-backup` and `workspaces.upgrade-workspace-backup`, the primary screenshot must show
the restored Last page and history. Also include a top-level `history`
object in the same comment. Use an integer `click_ms` from 1 to 5000,
`saved_sha256` and `reopened_sha256` for the backup file immediately
after saving and again when selecting the record, and `back` and `forward`
for distinct base64 PNGs of First and Last with the navigation controls.
The two lowercase hex digests must match. Record the visible record time
and URLs in `observed`. Personal review must verify the images and
measurements against the selected record.

For PR reopen, add top-level `stages` with one value per screenshot in
restored, Back, Forward order. Record `tabs` (Settings first, then every
content tab), `selected` title, one-based `index`, all titles `behind` and
`ahead`, and Boolean `back` and `forward` availability. Use the page labels
from the loopback server. See REOPEN_STAGES in contract.py for the schema.

```json
{"target":"linux-x64","running":{"version":"<version>","floorp_version":"<Floorp version>","build_id":"<BuildID>","platform_id":"<platform BuildID>","build_id2":"<BuildID2>","abi":"x86_64","sha256":"<digest>"},"binding":"<case binding>","status":"pass","measured":{"ready":true},"observed":"<measured result>","screenshot":"<base64 PNG>"}
```

- The verifier checks all product results before waiting up to ten minutes
  for manual proof. Use exactly one confirmation per binding. CI reads up
  to five pages of 100 commit comments, enough for two 240-result matrices.
  A full fifth page or a repeated comment ID blocks an incomplete listing.
  Previous attempts have different bindings. Only the current proof can
  satisfy the requirement. Duplicate fields or confirmations for a current
  binding block the run. The verifier rechecks the comments and archive
  metadata after the observer turn and again after PR approval. There are no
  automatic product retries. For a transient failure keep the failed record,
  diagnose it, then rerun the whole candidate and QA sequence. Partial reruns
  can refer to obsolete artifacts. A regression requires a fix, fresh audit,
  new build and new evidence. Never re-sign or publish to recover a QA job.
- Budgets are three concurrent builds of at most 90 minutes each, three
  concurrent product jobs of 25 minutes each, and two controller jobs of
  22 minutes each. ACP uses at most two isolated turns for a PR and four
  for ordinary Stable runs, 135 seconds per turn, 256 KiB input and 2 MiB response stream.
  At most 48 planned cases and one optional exploration are dispatched per
  target. The Stable author may add twelve cases. Large or truncated diffs
  need explicit review.
- [GitHub Compare](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
  caps the file list at 300. At that boundary, the Stable
  controller compares both pinned Git trees in the protected checkout,
  verifies ancestry and cross-checks the API page. It includes every changed
  path and both sides of renames. Only Stable planning fetches history.
  The controller prioritizes application code for up to 112 short patch
  excerpts. A missing excerpt does not imply a file is irrelevant. The
  independent reviewer must reject insufficient context or coverage, and
  must identify the exact comparison digest when approving. Missing history,
  a mismatch, more than 3,000 paths or an oversized prompt stops planning.
  Investigate the range and gather sufficient context before another audit.
- Record actual billed runner minutes by OS from Actions and service-user
  ACUs from Devin Costs. Track retries, confirmed defects, false alarms and
  missed regressions by head and case. Unknown charges remain unknown.
  Stop expansion if observations disagree with reproduction or the budget
  is exceeded. For rollback, pause merges and publication, restore previous
  Rulesets with approval, set the affected variable to `off`, and keep
  release approvals and deterministic checks intact. Removing a gate does
  not convert a previous failure to a pass.

### Manual Web Apps edit fixture

Use an isolated disposable VM for each target with no network, shared
folders, roaming profile or host launcher integration. Block if unavailable.
The automated cancellation profile disables SSB and cannot confirm a rename.
For the manual edit case the manager must start and register its rename
observer. Editing can update native launchers inside the guest, including
Linux container changes. Destroy the whole VM afterwards.

From this directory inside the guest, before starting the candidate, create
a new profile. The command fails if the directory already exists.

```sh
python3 -B -c 'from pathlib import Path; import pwa; pwa.write_edit_fixture(Path("qa-edit"))'
```

Start the installed candidate with `--no-remote --profile` and the absolute
path to qa-edit. Use the same path on restart. The fixture enables SSB at
startup and seeds the assignment from
[SsbCommandLineHandler.test.mts](../../browser-features/modules/modules/pwa/test/SsbCommandLineHandler.test.mts).
Red uses a distinct URL to avoid colliding with Blue in container zero.
Confirm the prefs, menu and Container control before proceeding. Record a
missing prerequisite as blocked. Once ready, an error dialog, an unclaimed
rename or a change that vanishes after restart is a failure.

### Confirm removal in a separate disposable VM

Apply the offline isolation rules above to a new VM. Keep the automated
cancellation profile unchanged. From this directory with Floorp closed:

```sh
python3 -B -c 'from pathlib import Path; import pwa; pwa.write_edit_fixture(Path("qa-remove"), same_page=True)'
```

Start the packaged candidate with `--no-remote --profile` and the absolute
qa-remove path. This enables SSB in the guest and seeds two apps for the
same URL. Record both IDs and container keys, then follow `pwa.confirm-removal`.
Keep the screen recording continuous across confirmation. A reload can hide
a stale row. Inspect the saved store only with Floorp closed. Discard the VM.

### Personal Stable image review

For a Stable plan with manual evidence, Ryosuke-Asano must review the
actual images, each intermediate state, version, package digest, timing and
history. Reject evidence that omits a required step or obscures its outcome.
The verifier prints a SHA-256 of the plan digest and ordered confirmations.
Recompute it from the retained plan and comments. After matching the
fingerprint, post an unedited commit comment on that revision containing
`floorp-qa-reviewed-v1 <fingerprint>`. The same tester must explicitly approve
the evidence in a separate comment.
CI checks the reviewer and comment again before emitting a pass.
This does not replace release approval. For small Stable comparisons, any
missing or shortened patches must be recovered from both pinned trees within
the source budget before case authoring. A missing or oversized input blocks.


### Prepare a manual comment offline

Use a trusted checkout and a private working directory outside the repository.
Copy the gate plan from the current workflow. Obtain its digest, run ID and
attempt independently from the trusted plan job. Confirm the head and package
against that job. Trials do not qualify. Example for one required case:

```sh
python3 -B tools/agentic_qa/manual_form.py plan.json "$PLAN_SHA" "$RUN" "$ATTEMPT" linux-x64 common.two-window-restart my-case
python3 -B tools/agentic_qa/manual_form.py plan.json "$PLAN_SHA" "$RUN" "$ATTEMPT" linux-x64 common.two-window-restart my-case --prepare
```

Between commands, review the case in `instructions.json` as untrusted data.
Compare the binding with the job summary. Perform the case and fill the nulls
in `form.json` from actual measurements. Save redacted PNGs beside it using
the listed filenames. Only enter `pass` after checking every criterion.
Keep a failure or blocker for investigation. Never upload the directory.
Before preparing the draft, run the second command with `--budget` in place
of `--prepare` after filling the observations. This reports the safe equal
share in **bytes per PNG** and the shared base64 allowance for this specific
form. Include every named view, the contact sheet and any history images.
The 65,535-character limit includes the prefix, LF and canonical ASCII JSON
with all observations. Each PNG costs four characters per started three
bytes. Unused space can go to another image. On overflow, the helper prints
each file's actual bytes and maximum bytes with all other files unchanged.
The maxima cannot be used simultaneously. Keep the original observations
and all distinct, readable, redacted views. The helper never edits PNGs.
If the required evidence cannot fit intact, keep the case blocked. Never
split it into multiple comments or omit a view.

The second command validates local fields and encodes images in a new
`draft.txt`. Inspect the text and every image for accuracy and privacy.
Only Ryosuke-Asano may post the two lines once on the exact commit.
The helper cannot check live GitHub state, attest to observations, submit
comments or grant personal approval.

### Full Stable review for oversized uncapped comparisons

For fewer than 300 files and more than 80,000 recovered patch bytes, the
author and the independent reviewer each receive all complete patches in
their own session. Both roles see the full case set, specs and path list
with each batch. Require an explicit empty findings list, exact part digest
and nonempty impact summary per batch. A final turn considers interactions
across all batches and must acknowledge the digest of the ordered records.
The reviewer sees the final case set including additions. Stop on any
uncertainty, missing context or partial result. Never retry a rejection.

There are up to eight batches per role and one final turn per role, up to
20 total Stable turns across four sessions. Each multi-turn session has
a 360 second wall clock deadline, including the individual 135 second
limits. Per-turn input and stream limits are unchanged. A complete file
record must fit in 116,000 canonical bytes, aggregate recovery in 1 MiB,
and the controller input in 2 MiB. Never split a file, drop content or
substitute excerpts for an oversized part. Check contract capacity and
the model's context limits before enabling. A digest binds the submitted
material but cannot prove the model retained it.

### Daylight applicability on pull requests

Audit the complete matrix before determining scope. All 38 manual target
pairs remain required by default. Only a complete change to the explicitly
listed test-only paths in [daylight_scope.py](daylight_scope.py) can qualify.
The Daylight build includes Floorp source, so ordinary shipping changes,
shared updater code, signing, packaging, branding, registration, authentication,
CI, dependencies and unknown changes keep the full requirement.

After a passing coverage audit, Mira separately evaluates every file and
all nine impact areas. Only an affirmative no-impact assessment produces
the signed DAYLIGHT_SCOPE=UNAFFECTED line immediately before the report.
A missing or uncertain assessment keeps all cases. An invalid audit blocks QA.
The controller checks the signed scope and complete file list again before
accepting results. The plan and summary identify the review and omitted keys.
This leaves 24 manual pairs for a qualifying PR. No skipped case is a pass.
Stable coverage is unchanged. Run the full Daylight matrix before any
Daylight publication, irrespective of the scope of earlier PRs.


### Daylight manual evidence

Use the same bound manual confirmation for each required target. The
criterion, running build and contact sheet alone cannot pass these cases.
Include distinct PNGs in `views.baseline` and `views.results`. Attach
`stages` keyed by the exact scenario IDs. List expected outcomes from the
repository root with the command below. This prints expectations only.

```sh
PYTHONPATH=tools/agentic_qa python3 -B - <<'PY'
from cases import local
from contract import DAYLIGHT, daylight_checks
for case in local():
    if case["key"] in DAYLIGHT:
        for target in case["targets"]:
            print(case["key"], target, daylight_checks(case["key"], target))
PY
```

For each scenario record the actual `status`, numeric source `artifact` ID,
`input_sha256` of the package or fixture, `log_sha256` of the distinct
scenario trace, and `before` and `after` SHA-256 hashes of the same monitored
installation tree. For packaging and isolation controls monitor the baseline
that must remain untouched. Successful updates must change the tree.
On Linux x64, signed-full-update requires channel, profile_before,
profile_after, replacement_launched and replacement_launches for the valid
case, missing settings, foreign channel and retry. Use floorp-daylight,
absent, foreign and floorp-daylight respectively. Record a boolean and the
actual integer launch count. Compare the same profile marker on all copies.
Keep the varied settings file out of the monitored binary tree on each copy.
The channel diagnostic alone cannot establish that installation was blocked.

Retry the valid MAR on the restored original and compare the exact artifact
and tree hashes. For Mac record both CPUs. Only a documented earlier
channel-specific rejection may use `early-channel-rejection` in place of
`UPDATE_SETTINGS_FILE_CHANNEL`. A loader failure does not qualify.

Retain the complete per-case evidence specified in
[the Daylight matrix](../../.github/daylight/_qa/cases.yaml), including
native statuses, signing and process records, source IDs and BuildIDs,
for personal inspection. CI checks consistency, not the contents of
external logs. Ryosuke-Asano must match the recorded digests
to those records and the candidate. Leave blocked if any required signed
input, platform, retention approval or trace is missing. Do not use the
unsigned PR trial as a substitute for signed Daylight evidence.

### Optional manual evidence window for one PR

For a scheduled device session, configure the separate GitHub Environment
`agentic-qa-manual-ready` **before** opting in. Restrict deployments to the
main branch, require only Ryosuke-Asano (73892113), allow the owner to
review their own run, disable admin bypass and store no secrets there.
Leave the repository variable `AGENTIC_QA_HOLD_PR` unset for normal operation.
To wait on one PR, set it to that open PR's decimal number before the next
plan. The plan freezes the route using the verified PR number. No candidate
text, label or artifact selects it. Stable, unrelated and exempt PRs never
request the environment.

After product jobs finish, check the run, attempt, plan, head, per-target
build identities and result artifacts. Use the same manual forms and post
all required observations on the current commit. Only then approve
**Resume collection after manual evidence is posted** in that run. This
starts the existing collector. It does not approve any observation, replace
the final fingerprint review, or authorize distribution. The waiting job
has no checkout, repository permissions, credentials or verdict outputs.
A rejected or cancelled request cannot select direct collection. A product
job failure prevents collection. The collector still rejects invalid evidence
and waits at most 600 seconds for missing comments.

Keep the schedule inside the shortest artifact retention window (at most
seven days for the plan and results). If the base, head, attempt or evidence
changes, or an artifact expires, stop and prepare a fresh run. Remove the
variable after the scheduled plan has selected its route. This only affects
future plans. For rollback, stop any pending holds first, remove the variable,
and remove the dedicated environment only after all references have drained.
Do not change controller credentials, evidence review or release approvals.
