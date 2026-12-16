# Experimental local Hotfix host (M0)

For the current local feature packages, see the [migration inventory](#migration-inventory).

This is a local experiment, not the production loader and not a security
sandbox. The parent ESM host evaluates one pinned, self-contained classic script
fixture in a fresh system-principal `Cu.Sandbox` per activation. The fixture ABI
(`activate`, `attachWindow`, `health`, `deactivate`) and JSON-string broker are
experimental and are not the future `FeatureContext`. M0 fixtures only create a
generation-owned diagnostic marker on eligible browser windows. Stage 1 adds a
parent-only HUB registry and pinned HUB fixtures; Stage 2 adds restricted
parent-Actor page discovery and the Settings React transport. This remains
separate from the legacy loader and existing feature-data, preference, or
arbitrary network integrations.

## Core recovery in dev and test builds

Open **Tools → FeatureHost recovery** in a normal browser window. Select an
active built-in policy to disable that policy across windows. The startup
checkbox sets `nora.featureHost.disableOnStartup` for subsequent launches.
Troubleshoot Mode also blocks the host for that launch. This switch covers
hosted policies. Legacy chrome features have their own startup path.

When the legacy Workspaces controller is absent, the recovery command can show
one hidden ordinary workspace tab in this window. It preserves membership and
selection. Tabs hidden by another identified owner, groups and splits are
excluded. The legacy workspace marker is a limited recovery aid until Core
tracks visibility ownership directly.

On Linux, after a test build, run
`deno run -A tools/src/feature_host_recovery_acceptance.ts` from the repository
root. It creates a private synthetic profile and writes a trace under
`_dist/feature-recovery-<uuid>/`. Five launches check startup without the
development server, individual disable, blocked startup, invalid journals,
hidden tabs and failure of all six policies. A Marionette probe launches a
fixed Deno child through Gecko Subprocess and checks tab and menu operations
during a synchronous stall. This child only supplies a synthetic policy.
Packaged M0 scripts still run in the browser process. Run
`deno task test:host` for the simulated startup and child transport tests.

## M0 entry points

The M0 diagnostic host starts on explicit request.
`getM0FeatureHostExperimental(true)` is the explicit profile-root singleton
entrypoint and is restricted to `dev` or `test` mode. Browser tests use
`createM0FeatureHostForTests(true)`, which creates a UUID-named root below
`floorp-hotfix-m0-tests` and removes only that new root after clean shutdown. It
never deletes the persistent `floorp-hotfix-m0` experiment root. Both
entrypoints require opt-in. Fixture bytes and SHA-256 pins are in
`M0Fixtures.sys.mts`; separate HUB fixture bytes and pins are in
`HubFixtures.sys.mts`. Arbitrary package source and remote imports are not
accepted. No package GC is needed for this finite fixture set.

`ResourceScope` revokes synchronously. A handle's cleanup reference and
parent-scope reference are cleared before cleanup begins; repeated or reentrant
disposal while that cleanup is running is a non-awaiting no-op, while
`disposeAll()` retains the original cleanup result and aggregates bounded
errors/deadlines. Completed child-disposal reports stay with the root, and
pending nested scopes remain counted. The colocated browser test covers
delayed/manual disposal, child throw/timeout aggregation, nested resource
counts, and timer/resource bounds.

`ResourceScope.runTask(factory)` synchronously registers host-managed work
before calling the factory and supplies that scope's `AbortSignal`. Revocation
marks the whole child tree revoked before delivering abort notifications; task
creation and broker effects are then rejected while issued cleanup handles
remain usable. Task counts, pending tasks, observed rejections, and task
failures are tracked separately from resources. Stop invokes `deactivate` and
starts scope cleanup concurrently under one total two-second deadline; only
rejection with the exact scope `signal.reason` is treated as expected
cancellation. Lifecycle hook promises remain separately bounded rather than
becoming managed tasks, so activation failure/retry behavior is unchanged. The
signal and runner are host-internal and are not exposed through the JSON fixture
broker or as a new network/timer capability.

The experimental journal is schema 2. It records a strict before snapshot and
`PREPARED`/`OLD_STOPPED`/`CANDIDATE_READY` phase, plus one durable attempt
episode shared by startup and interrupted operations. Episodes allow at most two
distinct candidate digests; an evaluation is recorded before sandbox execution,
and a preflight rejection is recorded before fallback. Only `succeeded` and
`failed_restored` clear an episode. Recovery preserves the origin transaction,
refuses stale build proofs, treats durable disable intent as authoritative, and
leaves durable quarantine blocked without automatic repair. Schema-1 or
malformed records fail closed before fixture evaluation. Each pinned fixture
also carries host-schema/build, locked runtime BuildID, and capability metadata.
The store checks this tuple and the host's explicit capability allowlist before
returning bytes to the activation path; compatible package metadata is separate
from the health proof used for rollback.

The parent host is tested through its packaged
`resource://noraneko/modules/feature-host/FeatureHost.sys.mjs` system ESM URI.
It owns stable eligible-window IDs and observes `domwindowopened`, browser
delayed-startup completion, and `domwindowclosed`. Each activation snapshots a
finite W0 before evaluation; later windows are admitted only after terminal
publication and a bounded core `attachWindow` succeeds. Closing a window
detaches only its generation child scope without entering the management queue.
Initial markers stay staged until commit; staged-close cleanup failure
quarantines the candidate before commit. A post-commit attach/cleanup failure
stops and durably blocks the active generation while preserving desired intent.
Shutdown removes observers, load callbacks, readiness waiters, and tracked
window references. Native tests close a test-owned first attached window while
leaving the runner's original window open.

## M1 HUB contract (Stage 1 + Stage 2)

`HubRegistry.sys.mts` owns bounded JSON descriptors, generation leases,
host-epoch claims, detached snapshots, monotonically increasing HUB revisions,
and direct acknowledgement validation. Fixture requests contain only a
`hub.register` discriminator and a strict descriptor; pages and actors receive
only serialized `HubSnapshotMessage` values and return
`HubSnapshotAcknowledgement` values. Descriptors permit canonical
`/extensions/{featureId}/{localId}` routes, localization keys, optional
navigation metadata, and the fixed `message` view with bounded scalar
interpolation parameters. They cannot provide markup, renderers, callbacks,
privileged objects, external URLs, or feature-data writes.

`BrowserGlue.sys.mts` initializes shared HUB page discovery and registers the
`NRFeatureHub` JSWindowActor. Actor registration and adapter setup are
automatic, but discovery and connection are accepted only in `dev` or `test`
mode, including for `about:hub` and chrome Settings pages. This does not install
or activate the experimental FeatureHost or any experimental fixture.
`HubPageDiscovery.sys.mts` installs the shared `HubClientDiscoveryAdapter` used
by `HubRegistry.sys.mts` and discovers only parent-visible current top-level
documents in the finite captured W0. A document must be in an eligible normal
browser window (`navigator:browser`, visible toolbar, non-private, and not a Web
Panel), and the parent rechecks its current WindowGlobal and URI before
accepting a client. In `dev`/`test`, authorized documents are `about:hub` and
`chrome://noraneko-settings/...`; HTTP `localhost` or `127.0.0.1` additionally
requires `nora.dev.allow_http_loader` and the trusted Settings port resolved by
`launchDevPorts()`. Actor registration or a same-origin URL alone does not grant
parent authority.

The page sends a fresh `requestId` on connect/resync. The parent creates a
connection nonce; snapshots and page acknowledgements carry both values, and the
parent validates them against the current Actor connection and latest snapshot
before accepting an acknowledgement. The Settings `FeatureHubProvider`
acknowledges only after React has committed the matching view. Dynamic sidebar
items match the exact canonical pathname; built-in entries retain their existing
prefix matching. If a descriptor disappears while its URL remains open, the page
renders the localized unavailable section at that same URL rather than
redirecting or presenting stale content.

Native tests that inject fake parent clients into the packaged system ESM remain
core registry/lifecycle coverage only. They are separate from the real
Actor/React page-transport acceptance tests below and do not establish visual or
assistive-technology behavior.

### Verified Stage 2 packaged acceptance

Packaged-asset acceptance in `dev` mode with the HTTP loader explicitly disabled
passed M0, authorization, and history. The positive M0 path used a top-level
`about:hub` page and chrome Settings companion and completed the handshake and
publication. Authorization used live controlled HTTP HTML documents returning
200 from the Settings origin, wrong port, and dotted-host wrong origin. Wrong
origins and the HTTP-loader-off Settings document were rejected at the
registration boundary before parent discovery, with no HUB admission. A
private-window content document obtained an actual Actor but was rejected by the
parent as ineligible. These are development-mode packaged results, not
production-loader qualification.

The Back result was ordinary history: `pageshow.persisted` was false and both
WindowGlobal and inner-window identities changed. BFCache behavior is
unverified. The uninstrumented native feature-host group passed 8/8, and the
Settings provider acceptance passed 1/1. Native checks passed for all 24 changed
M1 module files. The scoped Pages check reports 15 Settings diagnostics (13
TS7017 and 2 TS2345); identical signatures reproduce on an isolated M0-base
tree, so these remain a baseline typecheck limitation rather than new M1
diagnostics.

Browser tests may reopen the same UUID-named test root after stopping its host.
The test-only write-fault adapter injects failures before or after native
`IOUtils.writeJSON`; reads still use native `IOUtils`. The test-only durable
write observer runs after the flushed atomic journal replacement and the
in-memory record update, and receives a detached snapshot. The production
singleton rejects this test option. These barriers do not simulate power loss,
failure during rename, or failure during flush.

`deno task test:hotfix-process` is a Linux-only process-death runner. It uses a
fresh private profile and M0 UUID root, a dedicated Marionette port, and a
verified browser session/process group. The scenario driver uses the packaged
FeatureHost system ESM and normal install/enable/update/disable operations; the
journal is not seeded and crash boundaries do not call graceful host shutdown.
The eight crash-boundary scenarios run with W0 empty and test windows excluded;
existing UI window lifecycle coverage remains in the native FeatureHost tests,
separately. A distinct ninth first-window continuity scenario opens normal W1
and W2 with window exclusion disabled, closes W1 from Marionette-controlled W2,
then updates, disables, enables, and shuts down the host. This continuity
evidence is Linux x86_64 only; it makes no heap-leak, isolation, or other-OS
claim. The supervisor records the durable journal snapshots, process identities,
BuildID, runtime-lock hashes, per-process payload evaluation counts, recovery
results, and assertions in `_dist/hotfix-process-test-runs/`; browser stdout and
stderr are retained there as well. Current Linux process-death coverage kills at
update `PREPARED`, `OLD_STOPPED`, `CANDIDATE_READY`, and
`committed_pending_publish`; repeats fallback-pending interruption before the
attempt marker; interrupts after the fallback attempt marker and verifies
exhaustion without re-evaluation; and covers disabled-update `PREPARED`, durable
disable intent, and interrupted enable. This is not evidence for other platforms
or for power-failure / in-rename / in-flush behavior. The recorded process
matrix evidence is Linux x86_64 only; Linux aarch64 process recovery has not
been verified. HUB UI readiness, signing, migration, and production loader
integration are not included.

## Design acceptance cases

The case names and numbers below match the reconstructed v0.2 design cases in
`daylight-experimental-rollout-plan.md`. Statuses describe this local prototype
and its colocated tests, not full M0 acceptance.

| #  | Design case                                       | Slice status                                                                                                                                                                                                        |
| -- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | import top-level failure                          | Partial: broken fixture rejection exists; legacy ownership is out of scope.                                                                                                                                         |
| 2  | install                                           | Pinned fixture installation is pointer-only and performs zero evaluation.                                                                                                                                           |
| 3  | disabled update crash                             | Native synthetic case and Linux process-kill `PREPARED` case restore the before pointer without evaluation.                                                                                                         |
| 4  | enable failure / disable crash intent             | Native recovery and Linux process kills cover interrupted enable and durable disable intent without evaluation.                                                                                                     |
| 5  | v1→v2→v1 and re-enable                            | Existing native lifecycle test exercises fresh sandbox generations.                                                                                                                                                 |
| 6  | old callback/disposer delay                       | Partial: stale wrappers and broker callbacks are measured; no sandbox security or heap-leak claim.                                                                                                                  |
| 7  | hook needs task release                           | Native: abort precedes deactivate; released tasks drain concurrently with global/window disposal under one deadline.                                                                                                |
| 8  | concurrent dispose / hook throw / timeout         | Native: task, hook, child/window, resource, deadline, and sandbox teardown outcomes are aggregated.                                                                                                                 |
| 9  | W0 capture / window churn                         | Native: W0/window churn tests; Linux x86_64 process case proves real W1-to-W2 continuity.                                                                                                                           |
| 10 | no HUB tab / ack / live disconnect                | Core: empty W0 and live/closed/stale acks. Actor: allowed Settings/loopback, wrong port/origin/private/iframe exclusion, and genuine page ack; packaged HTTP-off rejects before parent discovery with no admission. |
| 11 | precommit / revision update                       | Native tests cover pending replay, descriptor conflict ordering, dequeue revision checks, and bounded-queue busy.                                                                                                   |
| 12 | postcommit publication / attach failure           | Core: ack-gated commit and post-commit failures. Actor/React: second-window admission and ordinary history; no BFCache proof.                                                                                       |
| 13 | PREPARED crash recovery                           | Schema-2 recovery has Linux process-kill coverage at PREPARED, OLD_STOPPED, CANDIDATE_READY, and disabled update.                                                                                                   |
| 14 | interrupted / repeated attempts                   | Linux process kills repeat fallback-before-mark and verify bounded digest exhaustion without retry.                                                                                                                 |
| 15 | rejected selected package / corrupt record        | Preflight rejection may use one proof-eligible fallback; malformed/incompatible records evaluate nothing.                                                                                                           |
| 16 | candidate failure / old restore / cleanup failure | Candidate failure restores only a current-health before generation within the two-candidate budget.                                                                                                                 |
| 17 | private-mode existing feature migration           | Deferred to M2.                                                                                                                                                                                                     |
| 18 | fifty-update session                              | Native test compares resource, window-scope, task, and timer baselines and fresh wrappers across 50 updates.                                                                                                        |
| 19 | profile/data compatibility                        | Deferred to M2; no existing feature data is touched.                                                                                                                                                                |
| 20 | terminal write after publish                      | Before/after-replace fault paths preserve durable success when present and block the current runtime.                                                                                                               |
| 21 | new request / lost response / txId reuse / expiry | Native: detached replay; 32 archived + last persist on reopen; retry unknown/no effects; current-revision tx works.                                                                                                 |
| 22 | host/runtime build tuple change                   | Package compatibility metadata and rollback health proof are separately exact-tuple gated.                                                                                                                          |
| 23 | startup fallback / crash boundary                 | Linux process kills cover committed update publication and fallback recovery; other crash models remain open.                                                                                                       |

The original test files are at the `feature-host/` directory root:
`HubRegistry.test.mts`, `M0HubLifecycle.test.mts`, and `M0FeatureHost.test.mts`.
`HubRegistry.test.mts` and `M0FeatureHost.test.mts` cover core/unit behavior;
`M0HubLifecycle.test.mts` also contains real Actor/React HUB cases. Compile
production modules before starting the browser with
`deno task feles-build build --phase before-mach`, then run each suite with:

```sh
deno task test --near browser-features/modules/modules/feature-host/HubRegistry.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/M0HubLifecycle.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/M0FeatureHost.test.mts --layer esm
```

The 50-update lifecycle case is in `M0FeatureHost.test.mts`'s `runAllTests`. The
grouped `feature-host` directory target runs these suites and the M1 Actor
acceptance files below:
`deno task test --near browser-features/modules/modules/feature-host --layer esm`.
The separate Linux M0 process-death matrix runs with
`deno task test:hotfix-process`; Deno harness tests run with
`deno task test:host`.

The real Actor/React acceptance targets are
`M1HubAuthorizationAcceptance.test.mts`, `M1HubResyncAcceptance.test.mts`,
`M1HubAckFencingAcceptance.test.mts`, `M1HubWindowAdmissionAcceptance.test.mts`,
and `M1HubHistoryAcceptance.test.mts`. Run them individually with:

```sh
deno task test --near browser-features/modules/modules/feature-host/test/M1HubAuthorizationAcceptance.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/test/M1HubResyncAcceptance.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/test/M1HubAckFencingAcceptance.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/test/M1HubWindowAdmissionAcceptance.test.mts --layer esm
deno task test --near browser-features/modules/modules/feature-host/test/M1HubHistoryAcceptance.test.mts --layer esm
```

The Settings React provider/navigation test is run with
`deno task test --near browser-features/pages-settings/test/lib/feature-hub-provider.test.tsx --layer pages`.

Remaining validation gaps: the current Back test was ordinary session history
(`pageshow.persisted` was false and restored WindowGlobal/inner-window identity
changed), so BFCache behavior is unverified. Cross-platform screen-reader/AT and
visual HCM checks, signing/distribution, existing-feature/private migration, and
production-loader integration remain unverified. This development-mode packaged
run does not establish production qualification or source/installed runtime
equivalence. Core-only tests and development-mode Actor tests do not close those
gaps or establish complete M0/M1 acceptance.

## Local findbar placement experiment

In a dev or test build, set `nora.dev.findbar_placement_feature` to `true`
before startup to let FeatureHost manage findbar placement in normal browser
windows. The package sources and pinned versions live in
[`browser-features/packages/findbar-placement`](../../../packages/findbar-placement/).
Version `v1` honors the existing `searchBarTop` setting. The `v2` test
version selects the browser's default placement. Disabling the hosted feature
also selects the browser default. Rolling back to `v1` reapplies the user's
setting. Private windows continue to follow the built-in setting.
To return all windows to the built-in behavior, turn off the experiment
preference and restart. The package never writes the user's design setting.

The package registers one of two placement values during activation. After
the lifecycle transaction commits its selection, the host publishes the value
to each eligible window. Chrome owns the stylesheet and reads the setting.

## Local multirow new-tab button experiment

Set `nora.dev.multirow_newtab_feature` before starting a dev or test build.
The [multirow package](../../../packages/multirow-newtab-placement/) selects
how the existing new-tab buttons are placed. With the multirow layout active,
`v1` follows the user's placement setting and `v2` selects the end of the
strip. Disabling the feature removes both placement sheets from hosted
windows. Rolling back restores the current user setting. Other tab layouts
use their original buttons and private windows follow the built-in setting.
The findbar, multirow and Forward experiments can be enabled independently.

## Local Forward button experiment

Set `nora.dev.forward_button_visibility_feature` before starting a dev or test
build. In normal windows, [v1 of the package](../../../packages/forward-button-visibility/)
follows the existing `autohideForwardButton` setting. When enabled, it hides
Forward at the end of history and shows it again after Back. With `v2` or the
hosted feature disabled, the browser shows its ordinary disabled Forward
button at the end of history. Rolling back to `v1` reapplies the current user
setting. Private windows and startups with the experiment off keep the built-in
behavior. The separate setting to hide both navigation buttons still applies.

The package registers a visibility policy. Browser chrome renders it in the
existing per-window stylesheet, including when a Lepton-family theme reads
the shared legacy preference. The browser keeps ownership of the toolbar,
navigation and settings. The experiment requires no profile data migration.

## Local Back button experiment

Set `nora.dev.back_button_visibility_feature` before starting a dev or test
build. In normal windows, the [Back package](../../../packages/back-button-visibility/)
registers `back-button-visibility.register` with `visibility: "user-setting"`
in v1 or `visibility: "browser-default"` in v2. Version 1 hides the disabled
Back button if `autohideBackButton` is on. Version 2 and disable show the
ordinary disabled button. Rollback reapplies the user's current setting.
Both versions display the enabled Back button when there is a prior page.

Each package can register only its own policy in eligible normal windows. The
browser reads the registry, applies the relevant Back rules in the existing
chrome-extras sheet and keeps ownership of the command, history and settings.
On disable, the registry releases the window policy and the sheet drops the
hosted auto-hide rule. Closing a window removes its subscription. Forward,
private windows, and the option to hide both navigation buttons keep their
own behavior.

## Local signed distribution

The signed host exposes `acquireFromTestDistribution(origin, distributionPublicKey)`
only when both the module build and the runtime startup setting are `dev` or
`test`. It fetches
`/floorp-feature-packages/v1/{featureId}/manifest.json` over HTTPS on
`127.0.0.1`. The manifest signs the feature ID and envelope SHA-256 with an
Ed25519 key distinct from the package keys. The host derives the package path
from that digest, verifies the envelope against its own compatibility,
capability, and key policy, then stages it without selecting or executing it.
Install, enable, update, disable, and rollback remain explicit. Reopening a
journal re-verifies the local cache without contacting the test server.

On Linux, prepare the locked Floorp Runtime and development dependencies in an
isolated checkout. With the browser closed, the default Vite ports free, and
OpenSSL 3, NSS `certutil`, and Xvfb installed, run from the repository root:

```sh
deno task dev-tool rebuild
xvfb-run -a deno run -A tools/src/feature_distribution_acceptance.ts
```

The runner generates ephemeral keys, trusts its HTTPS CA only in a disposable
profile, and uses the same acquisition API for the HUB menu, Back button, and
tab-strip wheel guard. It verifies one selected, loaded `about:hub` tab per
signed or built-in menu click, signed registration removal on disable, and
recovery with the test server stopped. Wheel checks dispatch pixel events
through the actual native tab container with real overflow and RTL inputs,
assert synchronous cancellation and state reset across policy changes, and
retain private-window, user-off, and opt-out controls. The wheel events are synthetic.

The Linux browser job in `colocated_runner_test.yml` runs the dev and production
checks on pull requests and pushes to `starlight` and `main`. Its production phase
rebuilds only the modules and restores development assets on exit. The dev and
production text logs are uploaded as CI evidence. Profiles, keys, and
certificates stay local to the runner.

To verify the production build guard, keep the dev startup and rebuild only
`loader-modules` with `MODE=production`. This changes the compiled code without
changing the startup preference used by the test harness. From the same checkout
with Bash:

```bash
buildid=$(< _dist/buildid2)
version=$(deno eval 'import { packageVersion } from "./tools/src/builder.ts"; console.log(packageVersion())')
(cd bridge/loader-modules && deno task build --env.MODE=production \
  "--env.__BUILDID2__=$buildid" "--env.__VERSION2__=$version")
xvfb-run -a deno run -A tools/src/feature_distribution_acceptance.ts --production-modules
deno task dev-tool rebuild
```

The guard run requires zero distribution requests even after switching the
runtime setting to `dev` or `test`. There is no production discovery, background
fetch, or Starlight configuration in this path.

## Migration inventory

The local signed HUB acceptance flow covers verification, a working
`about:hub` menu command, restartless update, disable and rollback, and
fresh-process recovery using the same test profile. A corrupt selected
envelope with a verified rollback restores that generation. Without one,
the host quarantines the selection without evaluating it and the browser
supplies the built-in HUB command. A rejected local envelope can also leave
the built-in command available before a usable package starts. If a verified
package fails its first activation, the built-in command remains available
when the inactive journal is reopened. The
[M3e runner](../../../../tools/src/hub_panel_menu_m3e_acceptance.ts) records
registry ownership, evaluation counts and the actual HUB navigation.

| Feature | Package owns | Browser owns | Local status |
| --- | --- | --- | --- |
| HUB menu | Registration of the `open-hub` command | Menu rendering, tab creation and private-window behavior | Pinned and signed paths use the same authored scripts. |
| Findbar placement | Selection of `top` or `browser-default` | Per-window stylesheet and the existing design setting | Opt-in in dev/test. Pinned and signed lifecycle tests cover update and rollback. |
| Multirow new-tab button | Selection of `user-setting` or `strip-end` | Existing buttons, layout, user setting and placement stylesheets | Opt-in in dev/test. Pinned and signed lifecycle tests cover window ownership and rollback. |
| Forward button | Selection of `user-setting` or `browser-default` | Navigation history, toolbar command, user settings and theme styles | Opt-in in dev/test. FH-20–22 cover lifecycle, stylesheet composition and navigation in real windows. |
| Back button | Selection of `user-setting` or `browser-default` | Navigation history, toolbar command, user settings and theme styles | Opt-in in dev/test. FH-23–24 cover local signed lifecycle, independent stylesheet composition and navigation. |
| Tab-strip wheel guard | Selection of `user-setting` or `axis-only` | Native listener, classifier, stream state, preferences, RTL and overflow | Opt-in via `nora.dev.tab_strip_wheel_guard_feature`. The signed distribution runner covers update, disable, rollback and offline recovery. |

The [FeatureHost QA matrix](../../../../.agents/qa/matrix/feature-host.yaml) lists acceptance criteria and evidence for these features.

The wheel package publishes a finite policy only at lifecycle boundaries. No
package call or sandbox crossing is added to the wheel handler. `axis-only`
intersects the existing preference with bit 1; a user value of zero remains off.
Changing or removing a hosted policy destroys the previous listener and stream
state. Private, production, and opted-out windows keep the built-in behavior.
The runner logs native dispatch timing for synthetic pixel events; hardware
trackpad QA and cross-platform timing remain separate follow-up work.

The following candidates are ordered using the [migration criteria](./daylight-experimental-rollout-plan.md#expansion-beyond-the-first-feature).

| Priority | Feature and package boundary | Checks before migration |
| --- | --- | --- |
| Deferred | [Split-view session restore](../../../chrome/common/split-view/patches/session-restore.ts) persists pane order and group identity per tab. Chrome currently owns both the stored data and its restoration. | Establish a compatible state format and verify restart, downgrade, private-window behavior and recovery of existing sessions before moving ownership. |

The local findbar tests cover the package lifecycle and the existing setting.
Process interruption during a findbar transaction, macOS window behavior and
assistive-technology checks remain open for this feature.
