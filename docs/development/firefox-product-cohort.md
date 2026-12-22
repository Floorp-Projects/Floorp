# Firefox product cohort

This expands the Floorp product-side work beyond the first 17-case evidence
contract. It records 289 original paths: 127 Tabs, 92 modern SessionStore, 70
legacy SessionStore. This is the union of all 288 previously selected paths and
the 283 distinct paths found in local execution logs. An older aggregate of 194
is not a pass list. No historical result is imported as a current pass.

The PR gate uses the most recent published Floorp-Runtime prerelease matching
`daily-debug-<number>`. Its Linux x64 Runtime and test archives come from
the same Daily build. The gate checks the packaged selected tests and
manifests against the original source from that build and uses them without
editing their contents.

The CI job uses its read-only GitHub token to look up release metadata. Local
Debug startup can use `FLOORP_RUNTIME_GITHUB_TOKEN` for the same lookup. If
GitHub's quota cannot reset within the retry window, local startup can reuse
an installed Debug Runtime whose marker and application identity match.

Run the plan generator with Python 3.11+ from a provisioned checkout:

```sh
python3 tools/firefox-product-tests/product_cohort.py \
  --source /absolute/matched-runtime-source \
  --support /absolute/extracted-common-and-mochitest-test-packages \
  --python /absolute/runtime-python \
  --floorp /absolute/assembled-product/floorp \
  --output /absolute/new-evidence-directory
```

It emits serial browser-chrome argv arrays (default 16 originals per batch). It
neither launches nor grants a check. An approved isolated supervisor must bind
the reviewed Floorp commit, actual assembled noraneko artifact, strict Runtime
and same-OBJDIR fixture/harness closure; provide its owned fresh
profile/display, network and teardown safeguards; compare active native
discovery to each planned batch; and keep original raw logs, actual process
exits, settings and leak results. DEV, STG and compiled product are separate
outcomes. Missing, inactive, unexpected, or unrun originals remain non-green;
never replace them with a smaller cohort. Adding the check to branch protection
requires a successful ordinary PR run. The existing 17-case receipt verifier
remains independent and cannot qualify this cohort.

Each job also emits the same invocation with stock `--dump-tests` for preflight.
Call `validate_discovery(job, document)` on that JSON before launching the
batch; wrong manifests, extra or missing cases, duplication, disabled cases and
non-pass expectations prevent admission. Batches never contain a single case:
this Runtime's original harness can remove the `disabled` entry when only one
test matches. A preflight mismatch is evidence to record, not a reason to
force-enable a test.

## CI workflow

`.github/workflows/firefox_product_gate.yml` runs check
`firefox-product-cohort (linux-x86_64)` on pull requests to `main`. The repository's
branch protection controls whether a merge requires this check. Three jobs run
in order, so no single job exceeds the hosted limit:

1. `Get the latest Daily Debug Runtime` downloads the Linux x64 Runtime and
   common, mochitest and condprof test archives from the same complete
   prerelease. The selected Daily run is recorded in the workflow summary.
2. `product assemble (linux-x86_64)` assembles the PR's Floorp changes around
   those precompiled Debug binaries. It uses the Daily's Runtime source
   revision for the matching Gecko resources and enables the crash reporter.
3. `firefox-product-cohort (linux-x86_64)` verifies the compiled binary and
   original test material, then runs the 289 selected tests in Mozilla's
   mochitest harness under Xvfb with a fresh profile for each batch. The
   workflow checks test discovery, process exits and leak results.

   Each temporary mochitest profile receives an empty language-pack catalog
   through a data URL and disables Floorp's remote notification feed. This
   isolates startup requests from the network while the stock harness enforces
   its non-local connection restriction. When an icon is unavailable locally,
   sidebar panels use the built-in globe and new-tab shortcuts use their
   title's first letter under that restriction.
   The profile requests full shutdown so the optimized browser can write its
   parent-process leak total before exiting.

   Two original about-page tests run in a dedicated Firefox Home profile
   using Floorp's supported `disableFloorpStart` setting. The BFCache test
   assumes Firefox's content-process `about:home` implementation. Its batch
   also runs the about-page process isolation test, preserving stock
   multi-case discovery. The other 287 originals run with Floorp Start
   enabled. Each batch records its profile in `summary.json`.

The assemble and test jobs download artifacts by the IDs returned by their
producer jobs. A failed-job rerun can reuse artifacts from successful jobs in
the same workflow run. The test job records both IDs and verifies the product
and test package identities before launching the browser.

The verdict is PASS only when all 289 originals end with an expected pass and
every batch exits zero with `suite_end`, no unexpected subtest, crash, leakcheck
failure (an explicit leakcheck error, missing totals, or bytes above the
harness threshold), unplanned test or surviving process. Sub-threshold leak
totals are kept in `summary.json` as warnings. Otherwise the job fails, and `summary.json`
lists every case as `pass`, `fail`, `crash`, `incomplete`, `unexecuted` or
`preflight_rejected`. This lane is the compiled product only; DEV
(`feles-build dev`) and STG (`feles-build stage`) are not exercised here.

## Session history assertion control

The Debug browser harness marks excess assertion counts as a known failure
in `browser-test.js`. The Floorp runner treats them as unexpected by default.
For `browser_sessionStorage.js`, two parent assertions at
`SessionHistoryEntry.cpp:1244` about replacing a child history entry also
occur in the unassembled Daily Debug Runtime.

When this exact signature is the only unexpected result in a clean product
batch, CI repeats the complete ordered batch with the same harness on the
unassembled Runtime from the same download. Both runs must have identical
case lists and their recorded test starts must match that order. The runner checks
the library hashes and requires two identical assertions, the same count
message, a passing test end and clean teardown on each side. A missing or
different control leaves the product failure in place. The product report
retains the original count failure under `daily_control.product_unexpected`
and both native records under `known_assertions` on a match. Control logs
are in `daily-control/` alongside the product evidence. The control does
not count toward the 289 product cases.

If `browser_tab_groups_saved.js` fails in a completed batch with no surviving
processes, the runner preserves the failed product summary and then runs the
same ordered batch on the separate Daily Runtime when available. Compare
`test_SaveTabGroups` cleanup and the first saved-group count in
`test_ignoreUnimportantTabGroups` in the two raw logs. The control report
and logs in `saved-groups-diagnostic/` never change the product verdict.

The same isolation and completion requirements apply when
`browser_multiselect_tabs_close_duplicate_tabs.js` fails. Compare the product
and `duplicate-tabs-diagnostic/` raw logs for the assertion count and the
`eBlur` event chain in `commonDialogWindow`. Each diagnostic runs at most
once after a failed product run. A matching Daily failure does not excuse
a product failure, and a passing control cannot establish its cause.

The harness passes `--setenv MOZ_AUTOMATION=1` to the browser for both runs.
This selects Firefox's automation behavior for Glean, which otherwise starts
a background metrics ping scheduler on a normal desktop profile. Setting the
variable on the Python harness would also enable retries and affect discovery.
The original leak checks and zero-byte parent threshold remain in force.
