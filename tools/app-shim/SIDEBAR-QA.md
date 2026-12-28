# Sidebar candidate QA and build receipts

Use a disposable macOS app and profile, never an installed browser or a
signed-in profile. The fixture scripts do not use accounts or complete
purchases.

The producer must:

1. Capture `source_revision(checkout)` from `sidebar_build_provenance.py` before
   building. A clean tree produces its commit; local changes produce an explicit
   snapshot, including untracked source files. Keep generated output ignored.
2. Build the chrome overlay with `deno task build` in `bridge/loader-features`.
   Build Hub separately in `browser-features/pages-settings` with
   `deno run -A npm:vite build --base=chrome://noraneko-settings/content/`.
   Package those generated entries in the candidate's `omni.ja`, using the same
   runtime version as the release candidate. This does not rebuild native Gecko.
3. Check that `source_revision(checkout)` is unchanged. Remove any obsolete
   `Contents/Resources/sidebar-build-provenance.json` before signing.
4. Sign and verify the candidate app according to the release's signing policy.
   Only then call `record_build(app, revision, kind)`. Valid kinds are
   `pr-chrome-overlay` and `release-overlay`. Fixture-only kinds cannot pass QA.
5. Keep the resulting `Candidate.app.sidebar-build-provenance.json` next to the
   tested app. It contains the source revision, archive hash, full signed native
   executable hash, bundle identity, native version/build, and candidate kind.
   This receipt is outside the inner app to avoid a circular dependency between
   resource sealing, the executable signature, and its hash. An enclosing
   installer may seal the sidecar after sealing its embedded candidate.

Run `python3 tools/app-shim/test-sidebar-build-provenance.py` for receipt tests.
Run the required native cases serially on a packaged overlay containing both
the Hub and the browser chrome from the same revision.

```sh
python3 -B tools/app-shim/test-sidebar-suite.py /path/to/Candidate.app \
  --expected-revision COMMIT_OR_SNAPSHOT --expected-build-kind pr-chrome-overlay
```

Use the approved revision from the review record as the expected revision.
Omitting it exits with code 2 before opening a browser. Each case owns a fresh profile and a build-verified report. A failed or
unverified case stops the suite. Preserve the attempt names and reports.

- `test-sidebar-live-badge.py` serves synthetic counts over loopback. Require
  two owning windows to show 3, dismiss in one, verify the other retains 3,
  change the count, restart with a neutral title and inspect the last-seen
  label. Switch workspaces and back with the same opted-in background document,
  verify a fresh count in both workspaces and restore the selected tab.
  With a closed approved page, revoke approval through its menu and
  require both the browser and saved preference to disappear.
- `test-sidebar-hub-restart.py` reorders three synthetic panels by keyboard,
  confirms deletion in a second window and quits. On reopening the same
  disposable profile it compares both rendered lists, complete saved records,
  startup approval, tab order, selection, vertical layout and closed history.
  Each owner reopens its own marked closed tab. Test and build revisions
  are recorded separately. A standalone previous-release comparison requires
  both `--expected-revision` (build) and `--expected-case-revision` (test).
  The mandatory suite requires one checkout and one build identity throughout.
- The scale and payment cases check the separate restart target below and
  an account-free checkout popup respectively.

The shared controller runs common smoke cases on all PR targets. Its current
operation vocabulary lacks badge delivery and inspection. Record native
evidence separately until a reviewed adapter supports these observations.

For the installer payload, pass `--expected-build-kind release-overlay` and its
release source snapshot, not the PR commit. A missing/stale receipt, modified
archive or executable, wrong source, or unexpected kind makes revision QA
`unverified` (exit 2), even if fixture behavior passes. Receipts identify the
locally produced candidate; they are not an independent signature or proof of a
reproducible build. Reports must disclose the native runtime/platform used.

Colocated chrome tests expose `runAllTests()` to the browser-integrated harness.
Hub management fixtures are under
`browser-features/pages-settings/test/integration/index.html?suite=management`.
Source checks, fixture behavior and the broader platform/scale acceptance matrix
are separate evidence. Do not infer Windows/Linux or 500-tab performance from a
macOS fixture pass.

## Restore 500 tabs

Run the scale case separately so other tests do not contend for the UI thread.
Use the same revision and build kind as for the live badge test.

```sh
python3 tools/app-shim/test-sidebar-live-badge.py /path/to/Candidate.app \
  --expected-revision COMMIT_OR_SNAPSHOT --expected-build-kind pr-chrome-overlay \
  --restore-scale
```

The fixture saves 500 ordered local tabs with tab 250 selected, vertical tabs
enabled and one approved web panel. After a clean quit it checks the entire
order, selection, layout, startup approval and a fresh count. The parent
GeckoMain profiler samples event delay from startup through restoration. The
limit is 1,000 ms for the maximum sampled delay. The report records the build,
platform, attempt and measurement range. Missing timing evidence or a gap
over one second leaves the run unverified. This measures UI responsiveness
with lazy tabs. It cannot establish network load time for 500 sites.

The native badge fixtures are separate from the shared Agentic QA matrix.
Its controller needs a reviewed operation for local badge delivery and
inspection before the matrix can report these observations.

## Dismissal scope

“Dismiss badge in this window” suppresses that browser's current display. It is
not a service-side read action or a profile-wide mute. Removing the local saved
snapshot does not stop another non-private owning window from saving its live
count again, even without a new unread event. That snapshot may appear as
last-seen on a subsequent restart. The menu tooltip states this scope. Turning
off startup loading is the separate profile-wide choice that stops saved-count
persistence and removes the snapshot; manually opened panels can still show live
metadata. The fixture asserts both local dismissal with another live writer and
saved-count removal on startup opt-out.

The native menu matrix uses two temporary, permission-free fixture extensions
with local HTML/JS, and removes both add-ons and their temporary directories. It
covers 22 captured stale commands and seven successful fresh-menu controls,
including real extension-ID changes. A queued container may finish starting when
its native popup is dismissed: that case checks the retained host, then the
committed container principal and command state. Initialized pages also retain
their content browser, document and per-load fixture state. None of these
fixture scripts is injected into a messaging service by the feature.
