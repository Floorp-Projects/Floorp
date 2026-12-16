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
| PR audit | Use the protected [audit Skill](../../.agents/skills/floorp-qa-audit/SKILL.md) and require the latest dedicated result for this PR and SHA. The CodeRabbit trial cannot authorize approval. No generic review fallback. |
| PR intake | [Protected workflow](../../.github/workflows/agentic_qa_pr.yml) checks GitHub association, workflow revision, run, attempt, head, current base and installer metadata. Merge revisions require the current base and head as the two parents in order. For a missing fork association, also require GitHub's PR merge ref and live fork identity. Check main directly at intake and every evidence recheck. If the PR and run both report the common ancestor, require a linked same-repository run, the exact current PR merge ref and SHA, a verified GitHub comparison and the current parents. Bind all three revisions through the final status. Preserve an outdated run and build a fresh candidate against current main. |
| Stable | Revalidate the production v2 bundle after all five native verifications. Match original installer IDs, bytes and identities. Compare with the previous published Stable. Separate Devin sessions add differential cases and audit the complete set. Alpha and validation-only runs are excluded. |
| Execution | The [Ubuntu controller](../../.github/workflows/agentic_qa.yml) fixes all applicable cases, including the common minimum. ACP orders the batch and may add one exploratory sequence of up to four operations from affected automated cases on that target. Each [product runner](../../.github/workflows/agentic_qa_product.yml) checks plan and ZIP digests before launch. The [execution Skill](../../.agents/skills/floorp-qa-run/SKILL.md) cannot change expectations or issue arbitrary operations. |
| Decision | CI reconstructs mandatory coverage and operation sequences, checks screenshots, shutdown and identity, then sends verified structured observations to ACP for cross-platform findings. Findings stop promotion. CI rechecks GitHub provenance, latest status and head. The enforcing PR status additionally requires independent evidence review. Only the separate status writer gets statuses write access. |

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
3. **Historical setup only. Devin Review is paused.** The PR controller now blocks
   before ACP by default. Only legacy tests opt into the GitHub status reader
   via `AGENTIC_QA_PR_AUDITOR=devin`. Do not set it in CI. The old procedure was
   to configure [Devin Review](https://docs.devin.ai/work-with-devin/devin-review#custom-reviewers)
   to sync the audit Skill from main. Enable account Post CI check and a
   Custom Reviewer named QA on every push to main-bound PRs. Choose Separate
   check and **There are no open findings**. Prove that an omitted new case,
   insufficient interaction coverage and an unobservable expectation each
   block. Correct the cases and require a new review on the new head.
   Inspect the actual commit statuses, provider ID, integration login, PR
   URL and reopening behavior. Set repository variable
   `AGENTIC_QA_REVIEWER_ID` only after confirming this contract. A checks-only
   provider or different contract needs an adapter and tests before use.
4. Set `AGENTIC_QA_MAINTAINERS` to comma-separated numeric GitHub user IDs.
   Set repository variables `AGENTIC_QA_PR` and `AGENTIC_QA_STABLE`
   independently to `shadow` when ready. Leave unset or `off` to disable.
   Shadow posts `Floorp / Agentic QA (shadow)` and preserves the existing
   release approval flow even on QA failure. A signed shadow run must be
   arranged as part of an authorized release. Do not dispatch a production
   release to test this change.
5. The unsigned PR process shares an account with its local recorder. Hashes
   establish byte consistency and provenance, but cannot establish that the
   process reported reality. Before enforcement, create a separate main-only
   Environment `agentic-qa-pr-evidence` with required maintainers, no
   self-review and no credentials. Independently verify the exact packages
   and evidence, reproducing the critical observations away from the PR
   runner. If confirmed, approve the deployment with only the 64-character
   fingerprint from the verification job summary in the approval comment.
   Verify it locally with `sha256sum verdict.json` from the same attempt's
   `qa-verdict-*` artifact. It covers the plan digest, result archive IDs
   and hashes, observations, manual proof and observer session. The approver
   must be an allowlisted user distinct from the PR author, workflow actor
   and manual testers. CI rechecks archive availability, unchanged manual
   confirmations, audit, current base and head after the wait. Reject or
   leave blocked if independent verification is unavailable.
6. Only after a permissions review and positive and negative live runs on
   all targets, obtain maintainer approval for `enforce`. For PRs verify the
   enforcing status on an actual head before adding `Floorp / Agentic QA`
   and the dedicated `Devin Review / QA` status to Rulesets with the correct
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
  case on the exact package and architecture. An allowlisted maintainer
  posts an unedited **commit comment on the target SHA** with first line
  `floorp-qa-v1` and the following JSON on the next line. Use the per-case
  binding in the plan job summary. Record the actual observation (12–2048
  characters) and a small, redacted, base64 PNG at least 64 by 64. Use
  non-interlaced 8-bit RGB or grayscale, optionally with alpha. Commit
  comments are public. If safe evidence cannot fit, keep the case blocked.
  Supply all measured fields from the case, with their original types. For a
  manual criterion quote the exact criterion under measured.criterion and
  describe the actual observations separately. The independent approver must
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
A second reviewer must compare the images, IDs, URLs and observations.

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
and URLs in `observed`. Independent review must verify the images and
measurements against the selected record.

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
  for Stable, 135 seconds per turn, 256 KiB input and 2 MiB response stream.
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

## Read-only CodeRabbit audit diagnostics

Devin Review is paused. Keep the PR gate off. PR intake and final revalidation
both stop on an unverified CodeRabbit contract, even if an older provider
reported success. The diagnostic runs separately from the controller.
No workflow permission changes, review requests or ACP calls are needed.

From a trusted checkout with PyYAML and GitHub CLI read access to the PR,
contents, statuses and checks, supply the PR, current head, check run ID and
review ID. Omit both IDs to list runs without selecting an attempt, or
omit the last argument if there is no corresponding review. Never
substitute a review from a previous head. Examples from two historical heads:

```sh
python3 -B tools/agentic_qa/coderabbit.py 3312 6cb7bd6db3e22e83edaad550f864da44ede84e22 152626555020 6353821786
python3 -B tools/agentic_qa/coderabbit.py 3312 22d1a472692ff12fad60d019c97c807f8c7ecfe9 152785116954
```

Exit 2 with an incomplete report is expected. A read error or stale target
also blocks. Preserve the JSON alongside the attempt. The local binding
includes the PR, base, head, expected PR matrix digest and both record IDs.
It cannot prove that the provider ran the same attempt or saw that matrix.
The check app (347564, coderabbitai) differs from the bot account
(136622811, coderabbitai[bot]). Mutable walkthroughs and inline counts
are diagnostic only. Neither zero findings nor matching text grants approval.

Keep receipts private. They include untrusted output and annotations. The
collector removes URL queries for display, reads all check attempts with
`filter=all`, rejects inconsistent counts and duplicates, and rereads the
publisher's checks after computing the matrix. A changed listing invalidates
the snapshot. List order is only a hint. Reruns may update the same ID.
Preserve separate snapshots before and after each attempt.

### What independent approval would require

1. Before requesting a review, confirm the repository's effective entitlement,
   remaining included reviews, check count and absence of extra charges.
   Keep the existing path instructions. A directory check on a trusted PR
   under [Auto](https://docs.coderabbit.ai/configuration/branch) can be
   author-controlled. Use an independently protected configuration revision
   for enforcement. Never accept the proposed PR's own policy as authority.
2. A protected job can calculate and retain a manifest with repository ID,
   PR, base and head, all changed paths including both sides of renames,
   policy and case digests, targets, build identities and attempt. Verify
   GitHub App ID and slug, PR association, exact check name, suite, run,
   final conclusion and open review threads. The [platform check
   name](https://docs.coderabbit.ai/pr-reviews/pre-merge-checks) uses an
   identity suffix. A display title, prefix or walkthrough cannot identify it.
3. Require an authenticated provider record linking the latest attempt to
   that manifest, the effective instructions, cases actually inspected,
   complete scope and disposition of serious findings. [Custom checks](https://docs.coderabbit.ai/pr-reviews/custom-checks)
   cannot inspect build artifacts or execute the suite. Validate execution
   evidence separately. Absent a provider binding, keep automation incomplete
   and obtain a separate independent review against the immutable manifest.
4. Demonstrate a concrete missing expectation on an isolated case and a
   corrected case on a new head. Remove fixtures and repeat on the final
   head. Revalidate the entire binding immediately before aggregation.
   Invalidate approval on changes, ambiguous retries or incomplete retrieval.

[Check 152626555020](https://github.com/Floorp-Projects/Floorp/runs/152626555020)
succeeded while [review 6353821786](https://github.com/Floorp-Projects/Floorp/pull/3312#pullrequestreview-6353821786)
reported 41 of 71 files selected and had 15 inline findings. No dedicated
QA result was observed. The [prior audit](https://github.com/Floorp-Projects/Floorp/pull/3312#pullrequestreview-6344448860)
also identified lost closed history, workspace and Web Apps coverage gaps.
The new manual scenarios require separate human observations on each target.

For the PR #3312 trial, [run 153186121828](https://github.com/Floorp-Projects/Floorp/runs/153186121828)
failed while the [general review](https://github.com/Floorp-Projects/Floorp/runs/153185075588)
succeeded. The diagnostic lists matching IDs in `trial_checks` using the observed
configuration identity, title and repository association. The external ID
does not establish the policy revision or the case digest. Keep the gate off.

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

### Advisory coverage check for Floorp pull requests

The [coverage policy](../../.coderabbit/pre-merge-checks/floorp-agentic-qa-audit.md)
applies to Floorp PRs that load this configuration. It reviews the case
design before execution. A failure identifies a coverage defect. Investigate
an inconclusive result and request independent review. No result overrides
the downstream requirements for measured execution, identity, approval and
release evidence. The check is advisory and is not a required branch check.
Revert the directory policy change to restore the previous scope.

Earlier trials on #3312 combined execution and coverage. The [second run](https://github.com/Floorp-Projects/Floorp/runs/153210594110)
identified the added removal case and still failed on missing evidence and
important findings. Both runs used the same policy blob and check name,
but their external IDs differed. Treat each ID as opaque. The provider
could not confirm disposition of the earlier findings on the second run.

Confirm [OSS eligibility](https://docs.coderabbit.ai/management/plans)
for this installation and any extra-check costs first. Missing Checks write
permission can send the result to the Walkthrough. Do not accept this fallback.
Before any integration, verify the dedicated issuer, exact PR and attempt,
trusted instruction revision, case digest, complete coverage, unresolved
findings and terminal result with both failing and corrected heads. Recheck
after superseding runs. Do not infer any of those fields from an AI summary.

### Independent Stable image review

For a Stable plan with manual evidence, a second maintainer must review the
actual images, each intermediate state, version, package digest, timing and
history. Reject evidence that omits a required step or obscures its outcome.
The verifier prints a SHA-256 of the plan digest and ordered confirmations.
Recompute it from the retained plan and comments. After matching the
fingerprint, post an unedited commit comment on that revision containing
`floorp-qa-reviewed-v1 <fingerprint>`. No manual tester can approve this
set. CI checks the reviewer and comment again before emitting a pass.
This does not replace release approval. For small Stable comparisons, any
missing or shortened patches must be recovered from both pinned trees within
the source budget before case authoring. A missing or oversized input blocks.
