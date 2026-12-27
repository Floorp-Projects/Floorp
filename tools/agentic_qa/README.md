<!-- SPDX-License-Identifier: MPL-2.0 -->

# Floorp Agentic QA runbook

## QA infrastructure PRs

The read-only reliability summary runs on scheduled and merge queue CI
completion. It samples the latest 20 completed PR and queue runs among
the last 100 completions and lists up to 30 recovered files, once per
job attempt. Queue wait includes scheduling overhead. Truncated pages,
unassigned runners and failed jobs are reported separately. Annotations
are untrusted diagnostics and never influence the verdict.

When signed PR QA needs infrastructure measurements, a verified active
integration run leaves a pending status and waiting artifact instead of
holding a runner. A metadata-only edit uses the same bounded form while the
newest package for the same repository, branch, PR association and head is
active. If a fork omits `pull_requests`, the packaging merge ref and SHA
must independently verify that PR; branch or head equality is insufficient.
Only the newest completed successful package is evidence. Failed, cancelled,
unknown-state or superseded packages block intake; never use an older green
package. Waiting artifacts are `qa-waiting-<backing run>-<attempt>-<pr>-<run>`
for integration and `qa-package-waiting-<backing run>-<attempt>-<pr>-<run>`
for package, and the status names the exact kind and run ID.

Package and integration are separate one-pass stages. A package wait exists
only on the first QA attempt. The second attempt may defer to integration
once only when the immutable same-run status chain contains that package
stage and no integration stage; otherwise it verifies in job. Recovery
listens for integration and PR QA completion. Package completion is not a
trigger: it already starts fresh PR QA, and rerunning the old backing QA can
cancel it through the shared concurrency group. The scheduled fallback scans
up to 100 recent integration and package runs from the last 36 hours and
reads the complete bounded inventories; incomplete, duplicate or changing
inventories fail closed. Exact branch, PR and merge association selects the
newest evidence family. Collision suppression is broader because completed
PR QA runs share concurrency by head repository and head SHA: an active
evaluation for any same-head candidate, including another PR association,
suppresses rerun. An unknown or legacy active QA title also suppresses it
because the candidate cannot be ruled out.

Recovery validates the exact unexpired artifact, archive digest and size,
provenance, canonical identity binding and protected status sequence before
repeating intake. A newer completed integration or package may rerun the
backing QA, but the older success is never evidence. During migration only,
an exact unexpired legacy `qa-waiting-<backing run>-<pr>-<run>` artifact may
complete an already pending first-attempt integration wait; it cannot prove
a package wait or later attempt. Mixed evidence, expiration, mutation, a
base change, a repeated stage or a consumed attempt remains blocking.

If main advances and the measured merge no longer matches, update the branch.
Recovery classifies the stale binding as needing fresh package and integration
evidence and never substitutes a verdict. Writer and reader share the bounded
newest-first commit-status history: at most ten pages of 100 rows, ending
only on a short page, with inconsistent rows rejected. The writer scans that
complete history, suppresses writes superseded by a newer same-context status,
and fails closed before its write would make the history reach 1,000 rows.

For same-repository PRs, the recovery job can rerun a cancelled, unassigned
Intel job once when GitHub explicitly reports hosted acquisition failure.
A successful partial rerun also needs a fresh infrastructure measurement.
The recovery job cannot publish statuses or re-enqueue removed merge groups.
Review its logs for the integration ID, attempt and requested job or run.

Only complete patches on the explicit control-plane allowlist in
`daylight_scope.py` qualify for `offline-qa`. Mixed product edits, renames,
deletions and unknown paths do not qualify. The queue listener and its
regression tests qualify. The separate host runner protocol requires an
exact set of three modified files with complete patches. It covers only
Intel runner selection, ad hoc signing of the disposable Intel test app,
the retry protocol and companion tests reviewed in
[the source diff](https://github.com/Floorp-Projects/Floorp/compare/913b83780747e313413658e5f4e351ba5d458f53...6d6194e3ebed99b78bc47d7c3287a7c27b90af3a).
No PR number or branch grants admission. Any new edit, missing file or
mixed policy change falls outside this protocol. The signed audit, current
build, full measurements and required checks still apply.

The closed browser operation vocabulary is control-plane adapter code, not a
product runner. `dynamic_browser.py` and `dynamic_schema.py` qualify only
when the same complete patch set also changes `test_dynamic_browser.py`.
That companion contract must pin the fixed DOM fixtures, preference handling
and observation semantics for every changed operation. Without the companion,
or with any path outside the explicit allowlist, the change cannot use the
offline scope.

A separate six-file protocol covers only the settings and workspace
[test fixture diff](https://github.com/Floorp-Projects/Floorp/compare/0d2e7627e4512dec21ba2133946b32b6410a8a28...e72851c93e1b258a3afcd8b4c5c0c64b2be0bb76).
Use `0d2e762 e72851c` for this comparison in the command below. All six
modified patches must match together. The independent audit, browser CI,
18 probes and queue validation remain mandatory.

To reproduce each SHA-256 entry in `daylight_scope.py`, run
`git diff --no-color --no-ext-diff -U3 --inter-hunk-context=1 913b837 6d6194e -- <path>`
in the source checkout. Hash the UTF-8 text starting at the first hunk
header, without the final newline. Compare this with the corresponding
GitHub file patch. Review the complete source before changing the protocol.
The measurement workflow remains outside this scope. Mira must independently confirm
no browser or device impact and sign the plan and PR description. The protected
controller requires candidate provenance and the full integration probe set
for the same tree. The probe runner must match the protected copy byte for
byte. Changes to the runner require a separate migration. It rechecks before publication. Queue admission checks the
latest signed review and measurements again. A missing observation blocks
this route. No browser or device pass is inferred from these measurements.

### Pinned Daylight automation evidence in a normal PR pass

Only the exact reviewed 33-file release-automation migration pinned in `_DAYLIGHT_AUTOMATION`, or one
complete standalone `.github/daylight/beta.json` modification, qualifies; no `daylight-tests` verdict
or plain-verdict bypass exists. Both use sealed `mode="pr"` product QA plus mandatory proof. Mixed,
unknown, renamed, deleted, duplicate, truncated, incomplete or non-regular-file changes are ineligible;
pins never approve code. Limits: 256 KiB migration, 8 KiB/80 lines Beta lock.

Mira must sign the exact fixed design for the full comparison: `common.smoke` startup/navigate/tabs and
`common.two-window-restart`, all required observations/images, on `linux-x64`, `windows-x64` and
`macos-arm64`. Generated missions are unsupported. Only the seven presently reviewed keys frozen in
`AUTOMATION_DEVICE_EXCLUSIONS` are excluded because the native device lab is unavailable; future, missing
or replaced device cases fail closed. Never report this as native, release or signing proof. Receipt reuse
requires exact fixed design, protocol, comparison and description.

The controller binds migration paths to exact base/head blobs and regular-file modes. A Beta lock must be
one regular-file blob transition with the pinned verification workflow unchanged on both sides. Candidate
content is never executed. The 18 probes and byte-identical runner apply. Pins come from Git objects
`6bbe0046f654465207e52dabd9950d92a017618c` and `22ccf972dcbcaf1c5098d7238b01d35831c15fe6`. If the
implementation head moves, regenerate them with `python3 tools/agentic_qa/daylight_scope.py
print-automation-pins <base> <head>` in the same reviewed edit. The nested no-newline fixture is the sole
exact patch-syntax exception enforced by the pin tests.

Deterministic proof requires genuine `pull_request` proof and independent `merge_group` proof with exact
repository, SHA, branch, association and attempt; successful `check`/`beta-review` jobs; and the protected
smoke job's successful `Run host tool tests` step. `workflow_dispatch` is not `pull_request` evidence.
Before the queue verdict and after its wait, recollect the signed review, infrastructure measurement and PR
proof; compare the original merge-group proof once without waiting and validate the current integration run
inventory. Missing, partial, skipped, failed, stale, mixed, replaced or ambiguous evidence fails closed.

Residual gaps: this pass does not approve Daylight for release, prove signing, native-device behavior or
update correctness beyond the tests that ran, or add the separately tracked missing feature case. Human,
implementation-PR, release and remaining maintainer review stay mandatory.

Each new PR head starts a fresh comparison. The design service proposes tests
for the change, Mira challenges the plan, and packaged Floorp runs both the
generated scenarios and the required regression matrix. The controller
checks machine evidence before the status writer reports on the exact HEAD when enabled.
Contributors use the normal code review and merge process. No QA evidence
submission or QA approval step is needed.

The workflows default to **off** when their variables are unset. A trial
exercises adapters and shadow reports a separate status. Neither establishes
production readiness. Keep the Firefox cohort, native Runtime checks, browser
integration, signing, bundle verification and release approvals enabled.

## QA infrastructure measurements

The [integration workflow](../../.github/workflows/colocated_runner_test.yml)
calls the [measurement workflow](../../.github/workflows/qa_infrastructure.yml)
on every PR and merge group, in parallel with browser checks. The protected
queue verifier requires successful integration, so a measurement failure
blocks the queue verdict. This also covers changes that mix browser and QA
code. It never removes a browser test, platform, device or release requirement.
The PR run checks the two parents of the proposed merge. The queue run checks
the queue base and generated revision. Both check the tree before and after
execution and require a clean tracked checkout.

The [fixed probes](infra_checks.py) exercise receipt validation, device selection,
offline exclusions, signed recovery, exact execution, preservation of the mandatory matrix, build provenance,
stale revisions, final revalidation and the product control comparisons. A missing
test, skip, expected failure or unexpected result fails the job. Review the job
summary and the `qa-infrastructure-<run>-<attempt>` artifact. It records the base,
head, checkout revision, tree and outcome of each probe.

This job executes candidate code with read-only permissions. Treat its artifact
as untrusted CI evidence. It cannot grant a signed Mira verdict, replace a
protected probe or authorize a merge. A failed audit still blocks promotion.

### Signed infrastructure requirements

Changes under `tools/agentic_qa/`, `tools/firefox-product-tests/` and the
candidate, Agentic QA, infrastructure and colocated runner workflows add the
fixed probe list to the signed design and audit policy digest. Receipts from
older policies cannot satisfy or suppress the current review. Unrelated PRs
keep their existing policy digest. Both sides of renames count. Mira
reviews the combined plan. Browser scenarios, independent review, device
classification and the entire applicable regression matrix remain mandatory.
Unclassified impact requires review. Only complete, non-sensitive edits to
the existing generator and its unit test can enter independent device scope
analysis as a generator-only change. Stable requirements are unchanged.

The protected controller checks the latest integration run on this head
and waits up to 12 minutes for the same active attempt during intake.
It verifies the called workflow revision, merge parents, tree equality,
artifact digest and exact passing probe inventory. It binds the run, attempt,
artifact ID and tree to the plan and verifies them again before verdict.
A rerun, missing report or mismatched scope blocks promotion. The candidate
never supplies the protected list of probes. Adding a probe requires changing
both the signer inventory and the measurement registry together.

GitHub pagination, duplicate responses and replacement attempts are
controller unit tests in `test_infra_evidence.py`. The browser YAML adapter
cannot observe GitHub API pages or the controller clock. A YAML scenario
would require a reviewed adapter with a fixture transport, a controllable
clock and recorded run identities. Never claim browser coverage of those
controller decisions through a proxy UI action.

## Phase 1.1 review handling

For eligible stylesheet-only changes Mira considers existing cases first for
cosmetic edits. FULL and BLOCK still take precedence. A fixed proposal still
requires an independent review and all selected execution evidence.

If all portions passed and the synthesis starts with an explicit Passed verdict
but ends inside the report string, one retry can use the remaining format
correction budget on the same current comparison.
Valid verdicts, missing inspections and negative decisions are never retried.
A QA processing error or unresolved coverage leaves the gate Inconclusive.
Neither is a product verdict. A blocking finding remains Failed.

## Phase 1 PR selection

Mira may propose an existing test matrix for a small modification to a
recognized UI component. The protected controller independently applies
[the eligibility rules](design_schema.py) to the complete patches. Changes
to sensitive behavior, new files, unknown paths and ambiguous device impact
cannot receive reduced coverage. Stable keeps its full matrix.

A fixed proposal selects one or more OS targets and case areas. Common
tests always run, and sidebar and vertical tab changes also require the
sidebar area. The independent coverage audit must pass and the signed
Daylight decision must exclude all device work. The controller still
checks all candidate packages, probes startup, navigation and tabs on the
first selected target, then runs the selected areas. There are no generated
cases, extra interaction or adaptive follow-up on this path.

PASS and WARN proposals require identical execution evidence. A minor
limitation appears in the signed audit or the warnings array in
observations.json. GitHub shows WARN only after successful verification.
Blocking findings, unverified results and machine failures cannot be
downgraded. FULL selects the generated route below. BLOCK stops planning.

A transient timeout or invalid model format may retry once during scope
selection or the first draft. An unavailable selection falls back to the
full designer. Review verdicts are never rerolled. Deploy the eight trusted
worker files and controller from the same revision. A policy change requires
fresh signed receipts for affected PRs.

## How a PR becomes a test plan

1. [PR QA candidate](../../.github/workflows/pr_qa_candidate.yml) builds
   unsigned packages for Linux x64, Windows x64 and macOS arm64 at the PR
   head and checks locked public Runtime bytes. The Firefox cohort builds
   a different revision. The [protected workflow](../../.github/workflows/agentic_qa_pr.yml)
   checks the association, workflow revision, run, attempt, head, current
   base and installer metadata. Only complete, simple prose patches outside
   referenced specifications can qualify for a recorded exemption.
2. [Mira's worker](mira_worker.py) inventories the net change, including
   deletions and renames, and recovers missing text patches where possible
   from pinned revisions. It reads the PR title and body, tracked matrices
   and referenced specifications. [Context selection](design_context.py)
   adds related implementation, tests and documentation from the same HEAD,
   including implementation candidates for test-only changes. Selection is
   bounded and cannot establish that every dependency was found.
3. The [designer](design.py) assesses normal use, errors and boundaries,
   regressions, interactions, persistence and restarts, platform differences,
   user journeys and latent risks. It proposes **one to three** required
   scenarios. Each names its targets and rationale and quotes an exact,
   nonempty added or removed line from a changed path. The [schema](design_schema.py)
   checks these references and every typed expectation. An unverifiable
   line or unsupported behavior blocks planning.
   On the fixed path the signed selection replaces steps 3 and 4 of design,
   retaining the independent coverage audit.
   A scenario can match an existing fixed or Stable test when the same
   behavior matters for the PR. Such a match does not demonstrate new coverage.
4. A fresh Mira reviewer checks the proposal against every assigned input.
   A multi-part review also checks joint effects after all parts pass.
   `Revise` sends findings to the designer once. The new proposal must
   change executable steps or target coverage. A second rejection,
   uncertainty, invalid response or incomplete inventory stops the design.
   The separate [coverage audit](mira_policy.md) still checks the repository
   matrix and generated proposal against the change. It can block the PR independently.
5. The trusted service signs the review, including the approved design and
   a digest of the title and body in `QA_DESIGN_V1`. The [verifier](mira_audit.py) requires the latest qualifying
   dedicated review for this PR, base, head, policy and file inventory.
   Legacy static-only receipts cannot authorize the generated plan.
   The controller rechecks the description, recovers missing patches,
   validates the proposal against the comparison and
   compiles the cases under `generated.*`. A generic review cannot substitute.

On a PR title or body edit, mark the status pending and compare the exact
description digest again at publication. For a metadata-only run, revalidate
the newest matching package against the same head, live base and merge.
If that exact package is active, leave the bounded package wait described
above instead of failing the edit. Never select an older passing package.
A signed pass for an earlier description requires a new design. A signed
rejection cannot be retried by editing text.
Mira caps automatic issuance at three receipts per head, base and policy.
Missing signatures or exhausted budgets block publication of a pass.

Treat descriptions, paths, patches, specifications, model answers and pixels
as untrusted data. A scenario contains 2–12 operations with at most two
restarts. The [operation schema](dynamic_schema.py) allows loopback navigation,
tab and window changes, private windows, sidebar, panel and vertical tab
changes, fixed design/preference probes, and restart. Each step predicts every
field for that operation. There is no interface for supplying scripts, shell
arguments, arbitrary URLs or selectors. Even probe operations have fixed
targets and fixtures. A change outside this vocabulary needs a reviewed adapter
or schema extension before it can receive coverage.

### Execution and decision

The [Ubuntu controller](../../.github/workflows/agentic_qa.yml) freezes the
required cases and their expectations. For PRs the controller schedules every audited case
once, affected cases first. It derives one additional interaction when a
single target supports 2–4 distinct affected operations starting with startup.
The agent designs the PR scenarios and responds to actual probe observations.
Stable retains its [execution role](../../.agents/skills/floorp-qa-run/SKILL.md).

- **Probe.** Fixed plans use common.smoke. The first generated PR case runs on its first target. Stable
  uses a bounded diagnostic sequence selected from supported actions.
  The [product runner](../../.github/workflows/agentic_qa_product.yml)
  verifies plan and package digests before launch. The controller validates
  the result and a separate model session inspects the images.
- **Adapt (generated and Stable plans).** The controller supplies measured observations, image findings,
  impact and operation schema to a fresh session. It proposes one follow-up
  on the probe target with a stated risk and a cited observation. Repeating
  a planned sequence in a fresh profile preserves every expected value.
  The additional execution cannot erase a failure. A separate auditor must approve it with no findings. The adapted plan binds
  the initial digest, probe receipts, observations and follow-up.
- **Run.** Each applicable target runs the full frozen batch, including
  generated cases and the required follow-up where assigned. The probe
  cannot replace a matrix result. [The driver](dynamic_browser.py) starts
  each generated scenario with a fresh profile and one blank tab. It uses
  Marionette to act, waits for UI state to settle, saves a screenshot per
  step and compares actual fields with the ordered predictions. For menu
  evidence the offline GitHub guest captures only the focused, stable panel
  view within its native widget. The regular chrome screenshot omits those
  pixels. Missing geometry, capture failures or repeated checkpoint images
  prevent a pass. Native panel capture is disabled on local desktops. It checks
  DOM visibility, selected tabs, labels and ARIA attributes, browser state
  and preferences. The read-only `inspect_sidebar` distinguishes actual
  sidebar geometry from controller state and the Floorp panel preference
  before any mutating action after restart. The read-only
  `inspect_accessibility` queries Gecko's accessibility tree for the selected
  tab's name, selected state, tab role and enclosing tab list after local
  navigation. DOM attributes cannot substitute for these measurements.
  `inspect_window_controls` reads menu-bar visibility and the fixed tab-strip
  control container through computed layout. `inspect_panel_chrome` is paired
  with the deterministic `panel_web_fixture` and reads only that fixed panel's
  selection, localized accessible names, fixed SVG icon, docked/overlay/floating
  mode and transparent or opaque chrome surfaces. `panel_overlay_on` and
  `panel_overlay_off` preserve the stored panel configuration while changing
  only its overlay boolean. `panel_float_on` and `panel_float_off` click the
  fixed float control once from the opposite state and require both the mode
  transition and a changed nonempty label; they do not hardcode a locale.
  `oneliner_on` and `oneliner_off` preserve the design configuration while
  changing only `uiCustomization.chromeExtras.tabbarOneLiner`, then wait for
  the generated sheet and nav/tab row transition. `inspect_oneliner_layout`
  requires the generated `--uc-oneliner-toolbar-reserve` declaration and its
  use, then reads fixed nav, tab-strip and urlbar rectangles for row state,
  geometric overlap, visibility (including opacity) and usable width.
  `close_hover_on` and `close_hover_off` preserve the design configuration
  while changing only
  `uiCustomization.chromeExtras.clippedTabCloseButtonOnHover`.
  `close_hover_probe` applies the fixed inspector `:hover` lock to the first
  eligible unpinned background tab after releasing any earlier probe lock, and
  `close_hover_clear` removes it. `inspect_close_hover` reads the setting,
  generated rule, eligibility, close-button display/visibility/opacity,
  containment and unchanged full tab geometry; stability is null rather than
  true before any probe or after the probed tab disappears. Ordinary
  vertical and multirow operations can express the exclusion states.
  `inspect_scrollbar_nodrag` verifies exactly one fixed data-URI agent sheet
  with a bare `scrollbar` rule and important `-moz-window-dragging: no-drag`.
  `rounded_page_on` and `rounded_page_off` preserve the design configuration
  while changing only `uiCustomization.display.deleteBrowserBorder`.
  `split_view_fixture` uses the fixed browser split-view API on the first two
  existing tabs; authors create those tabs with ordinary vocabulary first.
  `inspect_rounded_page` reads fixed computed geometry for the opt-in normal
  page card: outer radius, clipping, frame widths, shadow suppression, inner
  radius and separator, split-view exclusion and transparent legacy ancestors.
  `inspect_content_surface` reads persisted lepton/fully-dark state and
  computed transparency on fixed content surfaces, while
  `content_pendingpaint` explicitly applies the native pendingpaint state as a
  probe. None of these operations accepts a selector, URL or script.
- **Verify.** [The contract](contract.py) checks the returned target set,
  case bindings, action logs, package identity, shutdown, observations and
  PNGs. [Verification policy](verification.py) derives the expected values,
  checkpoints, methods and required evidence from each sealed case. Mira
  audits the design. Every image remains in the bound action log. Machine
  checks decide state, ordering, persistence, timing and file contents.
  [The pixel reader](vision_report.py) processes only qualitative checkpoints,
  such as obscured controls, clipping and visual separation. Only those
  captures and their local measurements reach individual visual review.
  Other frames retain hashes without a model judgment. Probe designers can
  cite any measured step. An independent session reviews the structured
  results against change intent. Publication reconstructs the complete
  capture inventory and requires every designated judgment.
  Within the outer 40 pixels, a visible rail must have at least three
  separate bands of contrast (72 levels in a color channel across at least
  three consecutive rows). A flat crop or explicit absence of icons
  contradicts a visible rail.
  It verifies the ordered labels, stripped PNG hashes, target, model and
  plan digest before submitting the captions and measurements to ACP.
  Each turn gets measurements for the pictured cases. For local fixtures,
  the reviewer can compare sparse OCR and captions with bands of dark
  pixels in the top-left 220 by 240 pixels of the frame. A tab title and
  a heading in the content area can have the same text. Band coordinates
  help distinguish them but cannot establish the text or a passing result.
  A rejected response reports only the error category and a one-based
  position in the target's ordered frames. For a count mismatch the
  position is the first frame of the affected turn.
  Captions are untrusted data. Neither a model's opinion nor a change in
  background color proves the expected state. The observations retain
  the per-frame readings and ACP assessments for review.
  Independent per-target sessions and a cross-platform observer can flag
  discrepancies. An empty findings list alone cannot pass a run. CI
  rechecks evidence and provenance before writing `verdict.json`.
  A fresh read-only job downloads that exact artifact ID, verifies the
  sealed plan and verdict hashes, recomputes every result from the product
  archives and rechecks the current candidate before returning a pass.
- **Report.** The PR and queue writers alone have statuses write access.
  The PR writer binds its success to the actual build tree and status ID.
  The queue writer checks the single squash entry, latest status in the same
  rollout mode, protected run and matching artifacts. The current main, PR
  head, description and exact queued tree must still agree before publication.
  It checks the live PR and records success or failure on the source head
  with an Actions link when identity can be established. Missing status,
  stale evidence and a blocked required result cannot satisfy enforcement.

Merge revisions require current base and head as the two parents in order.
A missing fork association also requires the PR merge ref and live fork
identity. If GitHub reports the common ancestor for both PR and run, require
a linked same-repository run, the exact current merge ref and SHA, a verified
comparison and current parents. Bind all three revisions through final
status. Preserve an outdated run and build against current main.

### Diagnosing a missing queue result

1. Find the integration run for the current `merge_group` SHA. A successful
   PR run alone cannot satisfy the queue. After integration completes,
   look for **Queue Agentic QA** on protected `main`. Its run is attached
   to the base, while its commit status targets the queued SHA.
2. If there is no run, compare the integration workflow's `name` with the
   listener on the default branch. GitHub interprets
   [workflow names as globs](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_runworkflows).
   Preserve the literal plus as `\+` in a single-quoted YAML string.
3. A skipped queue job is expected after ordinary PR or push runs. For a
   queue event, check the source path, repository ID, queue ref, protected
   base and rollout mode in the job condition.
4. If verification fails, inspect the latest PR status and its receipt,
   the live queue entry and the tree IDs. For signed infrastructure QA,
   check the current review and the measurement artifact for the latest
   integration attempt. A new queue entry needs its own verification.

## Product isolation

Gate jobs use the protected runner code. Trial code comes from the PR and
cannot qualify as trusted evidence. Product jobs run on disposable
GitHub-hosted guests. Package fetching precedes browser execution.
The browser step receives no Mira signing key or controller model key.
It uses temporary synthetic profiles, fixed local pages and packaged binaries.

- Linux uses Xvfb and [a network namespace](offline.sh) with loopback up.
  The runner stays outside it and the Python process drops privileges.
  A prelaunch display outage records an unavailable display. The wrapper
  never starts a second browser command after the first one begins.
- [macOS](offline-macos.sh) retains the guest GUI session and creates a
  dedicated primary group for the product command. A PF anchor blocks TCP
  and UDP outside loopback for that group. Gecko retains its native content
  sandbox. Missing filter rules or a group mismatch prevent execution.
  This controls sockets of the group, not arbitrary OS services.
- Windows [firewall rules](offline.ps1) cover enumerated installed executables,
  including the previous package when present. This is a per-program control.
  It does not prove whole-guest network isolation or cover arbitrary helpers.

Keep native Web Apps edits confined to disposable isolated guests. They can
update native launchers. Never point them at a developer profile, shared
launcher directory or persistent machine. The PR package and local recorder
share an account. Hashes establish consistency across handoffs but cannot
prove truth against a malicious process under that account. Independent
verification and image checks have this limitation too.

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
behavior not detectable from an entry point.

## Required browser observations

[The matrix](../../_qa/cases.yaml) defines applicability. [The contract](contract.py)
defines exact measurements, types, transition names and permitted image
sets in `CHECKPOINTS`, `CHECKPOINT_VIEWS` and `REOPEN_STAGES`. The runner
records each transition when it occurs. The separate contact image and
named transition PNGs must be distinct. Missing intermediate evidence
cannot be inferred from the final screen.

### Restore and navigation

- `common.two-window-restart` requires two windows across clean quit and
  restart. One retains First and Last with Last selected. The other retains
  One and Two with One selected. Images cover both windows on each launch.
- `panel-sidebar.restored-tabs` enables vertical tabs, toggles the Floorp
  sidebar and opens and closes an ordinary tab. It retains two marked
  pages in order with the last selected and a third page closed. Relaunch
  must preserve layout without reapplying it, allow switching away and back
  and keep the closed page absent.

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

### Backup and workspace transitions

[History scenarios](auto_history.py) use synthetic loopback pages and
the actual Settings controls. Both recent and upgrade reopen checks compare
the selected backup's SHA-256 with the saved record, require a 1–5,000 ms
click interval and capture distinct images for Last, Back to First and
Forward to Last. `workspaces.reopen-recent-backup` also compares every tab,
selection,
one-based history index (2, 1, 2), entries behind and ahead, and button
availability at all three stages.
`workspaces.upgrade-workspace-backup` seeds First and a hidden
Other in separate workspaces on previous Stable, checks reset left no fixture
pages, keeps Settings open and requires exactly one Last and one Other
after reopening with Workspaces disabled. This covers profile migration,
without establishing MAR, DEB, PPA or Portable delivery.

`workspaces.container-history` requires the same saved and reopened record,
one added tab and container 1 selected throughout Last → First → about:blank
→ First → Last. The three history entries and both navigation limits matter.

[Layout scenarios](auto_layout.py) check three independent paths.

- `workspaces.archive-history` archives and restores B with two tabs.
  It checks selection, the empty archive after restore, container IDs 1
  and 2, and Last → First → Last with exact indexes and navigation limits
  for both tabs. Other must survive removal.
- `workspaces.restored-sidebar-workspaces` restarts with First and Last in A,
  Last selected, Other in B, vertical tabs and sidebar visible. Switching
  First → Last → Other → Last checks workspace-specific bookmarks and
  tab membership. Restoring one closed tab must reduce the closed count
  from one to zero.
- `workspaces.reopen-layout` keeps the H-22/H-23 URL checks and exercises
  the packaged UI. QA Pair must contain One and Two, with Left and Right
  split outside the group. Only Settings remains before reopening. The
  restored strip must preserve all four URLs and their order. Collapse
  hides only the pair, expansion restores five tabs with the same label and
  members, and selecting Left must show both panes together in order.

### Web Apps

- `pwa.cancel-removal` disables launcher management and seeds two records
  for the same URL in separate containers. The runner opens Settings,
  expands navigation if necessary, cancels removal of QA Blue App and
  reopens Web Apps. The navigation path, viewport width and distinct prompt
  and list images accompany the two visible entries. Shutdown must leave
  the store byte-identical.
- `pwa.confirm-removal` enables the manager in an isolated guest. Confirming
  the Blue prompt must leave only `qa-sample-1` immediately, after reload,
  after restart and in the menu. The store must retain its URL key, ID and
  container 1 before and after restart. Reload cannot hide an initially stale row.
- `pwa.reset-deleted-container` checks the rename to QA Ocean, the deleted
  container warning for Red, the actual created and saved container IDs,
  and Reset clearing the warning. Both IDs, labels and default containers
  must survive restart without a warning. Keep the separate Settings
  integration tests for rejected writes and delayed list responses.

## Budgets and operating limits

These are rejection limits. They do not guarantee that a particular change
will fit, or that a provider has remaining quota.

- PR design accepts up to 300 changed files, 30,000 additions plus deletions
  and 12,000 characters of title and body combined. Additional related
  context is limited to eight files and 96 KiB total. Changed files in
  `browser-features/chrome/common/` allow 64 KiB each, all others 48 KiB.
  If any required source is unavailable or exceeds the budget, the device
  decision requires review. A description edit can refresh the design but
  retains the signed device decision (including unresolved impact) for
  the same base, head, change inventory and policy. The refreshed review
  links the earlier evidence. Operator recovery after a transient static
  audit failure also retains the prior signed decision for that comparison.
  A legacy exclusion incompatible with a
  required full matrix triggers a fresh design within the existing delivery
  limit. An unresolved decision stays unresolved. Display notes may be
  shortened to fit the signed design and decision. The controller still
  validates the decision.
  At most 12 portions, two proposals, 24 portion reviews and two combined
  reviews fit within the **1,200 second** design deadline. Inspection turns allow
  120 seconds. Design and independent review turns allow 180 seconds, each with 160,000 input bytes and 32,768 answer bytes.
  The validated design must fit in 16,384 bytes. Malformed answers and
  transport failures do not trigger a design retry.
- The separate static audit targets 97,000 serialized input characters
  plus shared context per portion. It allows up to 12 portions and a
  synthesis. Daylight applicability can require another assessment.
- The gate allows 48 planned cases, plus the bounded optional interaction
  and audited follow-up. Stable can propose up to twelve additions within
  the case limit. PR packaging allows three concurrent jobs of 90 minutes each.
  Product jobs run at most three at once, 25 minutes each. Controller jobs
  allow 49 minutes for planning, 38 for adaptation and 37 for verification.
  The probe includes 16 minutes for pixel inference. A separate matrix
  reads each target in parallel (up to three jobs at once), with 90 minutes
  of inference per job and a 100 minute job limit. The gate rechecks
  all original evidence and requires every protected job's exact output
  artifact ID and SHA-256 before independent visual assessment.
  Product timing assertions and ACP budgets are unchanged.
  Builds and Mira run in parallel. Planning waits up to 25 minutes for
  a missing receipt, rechecking the PR and main every 30 seconds. A signed
  failure ends the wait.
- [The runtime](vision_runtime.py) downloads the pinned
  [llama.cpp b13494](https://github.com/ggml-org/llama.cpp/releases/tag/b13494)
  and [Qwen3-VL 2B Q4_K_M with Q8_0 projection](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/tree/52d6c8ffea26cc873ac5ad116f8631268d7eb503)
  on the standard x64 Ubuntu controller, about 1.58 GB per job.
  Verify sizes and SHA-256 values on upgrades. The inference step receives
  no controller credentials. Each image runs in a fresh network namespace
  and chroot as an unprivileged user, with a 90 second watchdog, up to
  512 image tokens and 128 generated tokens. Missing downloads or unclear
  observations block the gate. Never switch to text-only self-attestation.
- [Controller ACP](devin.py) pins `swe-2-flash-medium` with a 135 second
  turn limit, 256 KiB text input and a 2 MiB response stream. A visual turn
  admits at most 12 images and 8 MiB of PNG data. Each visual session
  admits up to 108 images in batches, within 360 seconds. Budget for a
  scheduler, probe image review, follow-up designer and auditor, one visual
  session per product target and a final cross-platform observer. Stable
  also has separate author and reviewer sessions.

## Stable comparison

The protected controller revalidates the production v2 bundle after all
five native verifications. It matches original installer IDs, bytes and
identities against the bundle and compares with the previous published
Stable. Linux arm64 and macOS Intel join the three PR platforms. Alpha
and validation-only runs are excluded. Separate sessions author differential
cases and audit the complete set. The same probe, adaptation and evidence
checks apply before promotion.

For fewer than 300 changed files the controller must recover missing or
shortened patches within the source budget. An incomplete comparison blocks.

[GitHub Compare](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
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
18 author and reviewer turns before scheduling and execution. Each
multi-turn session has a 360 second wall clock deadline, including the individual 135 second
limits. Per-turn input and stream limits are unchanged. A complete file
record must fit in 116,000 canonical bytes, aggregate recovery in 1 MiB,
and the controller input in 2 MiB. Never split a file, drop content or
substitute excerpts for an oversized part. Check contract capacity and
the model's context limits before enabling. A digest binds the submitted
material but cannot prove the model retained it.

## Daylight device coverage

**A required device case blocks the gate without a trusted device result.**
The hosted [product runner](product.py) dispatches browser cases only.
It cannot produce the signed native device evidence. Trials identify
`device_not_run` separately. Gate verification still requires complete
coverage. An applicable PR needs a complete signed delivery from a trusted
lab before it can pass. Never use unsigned packages, model
statements, fabricated rows or an exemption to fill the gap.

### PR risk selection

The protected controller and Mira independently evaluate the complete base/head
comparison. Shared UI still needs all applicable browser checks, including
restart and interaction tests. Shipping the same code in two products does
not alone require device evidence. The PR intake summary names each selected
and excluded device case and links to the signed review. Selection runs again
against the current diff and receipt before acceptance.

| Evidence | Device obligations |
| --- | --- |
| Complete UI changes and signed `DAYLIGHT_SCOPE=UNAFFECTED` | No native cases. All browser checks remain. |
| Signed branding impact | Product isolation, update route and signed full update. |
| Signed shared updater impact | Update route, signed full update, elevated and macOS channels, product isolation, scheduled delivery (Linux x64). |
| Other affected areas, including signing and packaging | All device cases. |
| Recognized product and delivery changes | Full device matrix regardless of a narrower model recommendation. |
| Unclassified paths, missing context, unknown impact or invalid receipt | Stop for review. Resolve the evidence gap in a new reviewed revision. A person cannot override the gate. |

The union of all affected areas applies. `daylight_scope.py` checks both
sides of complete patches, changed import edges, helper reachability, entry
points and sensitive mechanisms. Only bounded feature-local changes may be
nominated, including accompanying browser specs, additive scenario steps
and hosted interaction adapters. Mira checks the changed HEAD sources and
device definitions for indirect impact in a separate turn. A partial or
missing response cannot authorize any exclusion. Device selections never
count as executions. Daylight publication still requires the entire matrix,
and Stable coverage is unchanged.

For a machine design, one interrupted impact request may be retried before
signing after rechecking the comparison. Invalid or unknown answers are
never resampled. Complete content-changing renames between known product
paths and product patches up to 30,000 changed lines and 1 MiB can only
require every device. The smaller UI exclusion limits remain unchanged.
Known product changes alongside verified local UI changes still require the
full matrix. A partial selection must name the exact complement of the
retained device cases in the sealed plan. Both worker and controller can
reconstruct one absent modified-file patch from the matching comparison
and pinned blobs. Partial or inconsistent patch data still blocks intake.
On redelivery a signed passing design predating the scope field may be
refreshed within the existing receipt limit. Negative or explicitly unresolved
decisions cannot be retried by redelivering the same comparison.

Run `python -m unittest test_mira_worker.Delivery.test_publication_selection_and_legacy_redelivery`
from this directory with OpenSSL for the local publication contract.
It uses ephemeral signatures and simulated API responses. Live validation
requires the signed review, selection summary and run-bound case artifacts
from the protected workflow for the actual candidate.

**Dedicated lab interface.** The production lab is a separate trust boundary.
A designated lab must consume only the final `qa-adapt-<run>-<attempt>` plan
of the protected workflow and validate the candidate and signed package
origins before using an isolated guest. Never execute a PR workflow on a
machine holding the lab signing key. No runner is registered by this code.
The external lab owns the devices, independent signing service and delivery.
The controller reads the pinned Ed25519 public key as 64 lowercase hex digits
from the repository variable `AGENTIC_QA_DEVICE_PUBLIC_KEY`. An absent pin
blocks a plan with applicable hardware cases.

For each required pair a separate main run at the exact protected base
must deliver one repository Actions artifact named `qa-device-` plus
`digest(binding(plan, target, item))` before collection. The binding includes
the run, attempt, plan hash, target, package identity and case hash.
[Delivery](device_delivery.py) rejects a missing, duplicate, expired,
same-run or stale artifact. [The bundle contract](device.py) requires a flat
ZIP with signed canonical manifest, native logs per checkpoint and three
distinct PNGs from disposable data. Only redacted synthetic observations may
be published. The dedicated signer attests to the exact input bytes and
physical observations. The controller checks the signature, hashes, native
oracles and image coverage. The final verification job independently fetches
and verifies the evidence again. Missing results block immediately. Synthetic
fixtures in [test_device.py](test_device.py) do not qualify the lab.

The [Daylight matrix](../../.github/daylight/_qa/cases.yaml) and
`daylight_checks` in [contract.py](contract.py) define the required native
scenarios. These include routes, full MAR packaging and updates, elevated
channel, macOS channel and installation isolation. A trusted execution
path needs separate baseline and results images, native logs, signing
and process records, source artifact IDs, BuildIDs, input and distinct
trace SHA-256 values and before/after hashes of the monitored tree.
Unchanged controls and successful updates have opposite tree expectations.

For Linux x64 signed updates the valid and retry copies must use
`floorp-daylight`. Missing settings and a foreign channel must prevent
replacement. Compare the same profile marker and actual replacement launch
counts, with varied settings outside the monitored tree. Retry on the
restored original with the same MAR bytes. macOS requires both CPUs and
only a documented earlier channel-specific rejection can substitute for
`UPDATE_SETTINGS_FILE_CHANNEL`. A loader failure is insufficient. Preserve
the full matrix before any Daylight publication irrespective of PR scope.

## Deployment and rollout

### Controller and service

Protect main and restrict the GitHub Environment `agentic-qa-controller`
to main. Store `WINDSURF_API_KEY` only there. Use a dedicated service
user with [Devin CLI access](https://docs.devin.ai/cli/enterprise/devin-auth).
Verify spend limits, pinned CLI archive and binary hashes, ACP v1 model
selection and isolated pixel inference before shadowing. Rotate by provisioning a
replacement, updating the environment secret, verifying a shadow session
and revoking the old key. On suspected exposure revoke immediately, stop
affected runs and investigate access history.

Deploy all eight files together from the same reviewed revision on the
trusted Mira host. Verify the deployed SHA-256 values against LF Git blobs.

| Files | Responsibility |
| --- | --- |
| [mira_worker.py](mira_worker.py), [mira_policy.md](mira_policy.md) | Intake, comparison, queue, static audit policy and signed delivery |
| [design.py](design.py), [design_context.py](design_context.py) | Design and independent revision loop, related source selection |
| [design_schema.py](design_schema.py), [dynamic_schema.py](dynamic_schema.py) | Shared design validation and operation vocabulary |
| [mira_audit.py](mira_audit.py), [daylight_scope.py](daylight_scope.py) | Signature verification and conservative device scope |

Keep the Ed25519 private key in the Mira service credential
`qa-signing.pem`, pin its public key on protected main and rotate keys and
policy with CI. The model process must never receive signing credentials.
Linux controllers require OpenSSL 3. Use one worker per persistent queue.
Verify startup identities in the service journal and log only bounded
stage, revision, portion, size, timing and verdict diagnostics.

### Workspace startup observations

Use `inspect_workspace` in a normal window to check completed startup,
the document and browser controls, visible tab count and the selected tab's
membership in the current workspace. This reads the resulting state. The
window readiness unit tests cover observer timing and cancellation.

### Packaged Web App address checks

The protected runner records the exact drag range before opening the native
Copy menu inside it. A changed range, missing field and unavailable Copy
command are distinct failures. Dismiss this menu without copying. The next
gesture owns the disposable guest clipboard.

The original five steps select all before copying on both launches. The
additional restart step declared by `auto_address.RESTART_STEP` requires
a collapsed selection instead on the second launch. Observe the same trusted
context-menu event before and after the field handler. Require full selection
before activating Copy and verify the paste in a fresh page. The controller
preserves mandatory steps across revisions. An unrecognized extension cannot
fall back to the original five steps. No candidate code is loaded by the runner.

### Generated Web App address checks

On an isolated hosted guest only, end a generated case or measured follow-up
with `pwa_copy_address` or `pwa_copy_selection`. Precede it only with navigation
to the two fixture pages, active or accessibility inspection, or normal-session
restart. The source window must be the sole normal window. Measure its named
controls and tab list immediately before opening the seeded loopback app.
Restart before this operation does not prove persistence of the Web App.

For the design tool only, emit an address case's `steps` as an object with
`prefix` (1–11 allowed steps) and `terminal` (one address step). Use separate
cases for the two copy gestures. Ordinary cases remain arrays. The worker
flattens the object before validation and independent review. Signed cases
and measured follow-ups retain the flat format and identical sequence rules.
On Windows the generated launch checks the source page measured just before
launch. Fixed settings and Web App cases still require the First fixture.

The first operation variant opens the native menu from a collapsed caret.
The second opens it inside a real drag selection. Both require a trusted
menu event, the exact range at command activation, and a trusted paste matching
the expected full URL or substring in the fixture. No clipboard contents
are returned. The final step screenshot shows the paste. These operations
supplement the fixed two-launch regression and do not replace it.

### Trial and status rollout

- The optional `[QA trial]` title marker on a same-repository PR targeting
  main exercises browser adapters and artifact handoff without audit
  credentials. The trial verifier reconstructs the matrix. `pr-trial`
  uses the three PR targets and replays two recorded ACP scenarios from
  [#3182](https://github.com/Floorp-Projects/Floorp/pull/3182) and
  [#3191](https://github.com/Floorp-Projects/Floorp/pull/3191) on their
  designed targets as interpreter regression tests. These examples in
  [trial_designs.json](trial_designs.json) never enter protected plans.
  `release-trial` uses the five Stable targets
  with pinned v12.21.4 and v12.21.5 packages. A successful trial cannot
  establish signed design, physical coverage or production acceptance.
- Set `AGENTIC_QA_PR` and `AGENTIC_QA_STABLE` separately. Unset or `off`
  disables that workflow path. `shadow` posts `Floorp / Agentic QA (shadow)`
  on PR heads and leaves the existing Stable release approval flow intact.
  Exercise signed Stable shadow only within an authorized release.
- Before `enforce`, validate live changed-line designs, independent revision,
  measured follow-ups, rejection of broken candidates, passing normal
  changes and renewed evaluation after a HEAD update. Check all applicable
  platforms and permissions. Neither mocks nor shadow alone establish
  enforcement. Verify the actual enforcing status on a PR head before any
  separately authorized Ruleset change requiring `Floorp / Agentic QA`
  with the correct provider and scope. Preserve existing required checks.
  Stable enforcement requires a pass for the exact assembled bundle before
  the existing installer and updater release approvals.

## Evidence, failures and recovery

Use the Actions summary and `qa-plan-*`, `qa-probe-*`, `qa-adapt-*`,
`qa-results-*` and `qa-verdict-*` artifacts. Match the source SHA, build
run and attempt, artifact IDs, ZIP hashes, version, BuildID, BuildID2,
architecture, log bindings and screenshots. Match every launch, including
previous Stable. Never combine attempts. Preserve redacted failure records
before the seven-day artifact expiry. Do not archive profiles, raw browser
exceptions, credentials or signed URLs.

- A missing, duplicated, stale, cancelled, blocked or altered required
  result cannot pass. Never retry a product command in place. Preserve the
  original failure. Once a transient cause is resolved, run the complete
  candidate and QA sequence again. A regression needs a fix, new audit,
  build and evidence. Never re-sign or publish to recover a job.
- The static audit assigns dotted IDs such as `1.1` to inputs. Synthesis
  accepts exact portion numbers such as `1`. Missing, repeated or foreign
  IDs block a pass. A manifest proves input distribution only.
  Transient service reads have up to three attempts and static audit
  transport failures up to two. The Phase 1.1 syntax retry shares the original
  deadline. Never retry a completed verdict. Check receipts after an ambiguous POST.
  Three queue failures move the job to a `.held` file.
- After a reviewed policy update, redeliver the original synchronize event
  for current HEAD on the trusted host. The latest matching signed receipt
  suppresses duplicate work, including Failed and Inconclusive outcomes.
  A stale policy cannot suppress a fresh audit. A late audit may require
  a fresh candidate run. A stale base or head requires a new comparison.
- For a resolved static audit transport incident only, first confirm the
  queue is idle and the latest signed Inconclusive receipt for this exact
  comparison has the worker's no-prior-failure marker. Only timeout,
  unexpected EOF, transport failure or worker exit during a portion or
  synthesis qualifies. Record the incident and review ID. In the private
  service working directory a trusted operator can create one empty file
  `qa-pending/retry-<PR>-<40-lowercase-head>-<review-id>`. The worker renames
  it to a persistent `.claimed` file. Keep it even if publication is
  ambiguous and inspect GitHub before intervening. The new signed review
  cites the original. Recovery cannot chain or override a substantive failure.
  Design errors do not qualify for this operator mechanism. Initial draft
  retries occur before signing.
- Record actual billed runner minutes by OS from Actions and service-user
  ACUs from Devin Costs. Track retries, confirmed defects, false alarms and
  missed regressions by head and case. Unknown charges remain unknown.
  Stop expansion if observations disagree with reproduction or the budget
  is exceeded. For rollback, pause merges and publication, restore previous
  Rulesets with approval, set the affected variable to `off`, and keep
  release approvals and deterministic checks intact. Removing a gate does
  not convert a previous failure to a pass.
