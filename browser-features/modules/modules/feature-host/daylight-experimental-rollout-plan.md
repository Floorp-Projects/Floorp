# FeatureHost Daylight experimental rollout plan

Status: proposal only. This document does not implement Daylight support, change
release behavior, merge `main` into `starlight`, or change any publishing workflow
or repository publishing setting.

Jira: KAN-151

The integration branch was renamed from `future` to `starlight`. Historical
observations below retain the branch name used at the time.

## Purpose

FeatureHost is the trusted-core foundation for packaging individual Floorp
features as signed packages and replacing, disabling, or rolling them back
without restarting the browser. Floorp Daylight is proposed as the experimental
channel where users can try that foundation before release-channel Floorp.

The release channel must remain unchanged. A user preference must never be
sufficient to activate FeatureHost in a release build.

The first Daylight surface should be deliberately narrow: the existing
`hub-panel-menu` HUB app-menu item, delivered as a signed feature package. This
is large enough to prove acquisition, verification, activation, update, disable,
rollback, restart recovery, and user recovery, while avoiding a general
migration of existing features or a general production loader replacement.

## Current facts

### FeatureHost on `future`

The `future` branch contains M0 through M3e from
[#3171](https://github.com/Floorp-Projects/Floorp/pull/3171),
[#3181](https://github.com/Floorp-Projects/Floorp/pull/3181),
[#3185](https://github.com/Floorp-Projects/Floorp/pull/3185),
[#3186](https://github.com/Floorp-Projects/Floorp/pull/3186),
[#3187](https://github.com/Floorp-Projects/Floorp/pull/3187),
[#3189](https://github.com/Floorp-Projects/Floorp/pull/3189),
[#3194](https://github.com/Floorp-Projects/Floorp/pull/3194),
[#3196](https://github.com/Floorp-Projects/Floorp/pull/3196), and
[#3201](https://github.com/Floorp-Projects/Floorp/pull/3201). These changes are
not on `main`.

At the time this plan was written, `origin/future` was 110 commits behind
`origin/main` and 67 commits ahead of it. Catch-up is therefore a release
prerequisite, not a cosmetic cleanup.

The current implementation is still dev/test oriented:

- `getM0FeatureHostExperimental(true)`, the generic test factories, and the
  signed M3c test facade reject startup modes other than `dev` or `test`.
- `HubPageDiscovery.sys.mts` accepts HUB clients only in `dev` or `test` mode;
  loopback HTTP additionally requires `nora.dev.allow_http_loader` and the
  trusted development Settings port.
- `HubPanelMenuBootstrap.sys.mts` selects `legacy` unless `nora.startup.mode` is
  `dev` or `test` and `nora.dev.hub_menu_feature` is true. `manual` mode is
  available through `nora.dev.hub_menu_manual_host`.
- The signed M3e path has extensive Linux evidence, but uses test facades,
  UUID-scoped test roots, controlled profiles, and a loopback HTTPS fixture.
- Windows, macOS, Linux aarch64 process recovery, visual/high-contrast behavior,
  screen-reader/assistive-technology behavior, BFCache behavior, production
  trust deployment, production distribution, production startup, and production
  loader integration are not established.

### Daylight packaging today

`package.yml` currently treats `beta: true` as the Daylight build input:

- it selects `floorp-daylight` / `noraneko-daylight` branding when present;
- it writes update channel `beta`;
- it points updates at
  `github.com/Floorp-Projects/Floorp/releases/download/beta/`.

This is not currently a usable public Daylight route:

- `provenance_mode` values `stable-v2` and `stable-v2-validation` reject beta
  packages, so only `legacy` can package a beta build;
- `stable-v2` also requires the production default branch, while this work is on
  `future`;
- `package_and_publish_release.yml` has production and Alpha paths but no
  Daylight path. The existing Alpha path is not a Daylight path: it packages a
  stable-v2 release-shaped Windows artifact and publishes a rolling `alpha`
  prerelease;
- the GitHub `beta` release is stale (`Floorp beta build: v11.23.0`, published
  in 2023) and does not represent the current Firefox/Gecko generation;
- repository metadata visible to this session reports `main` as protected, but
  this session could not confirm equivalent protection for `future`. A public
  experimental channel should not be built from that branch until its protection
  or an explicit compensating control is confirmed.

## Reconstructed v0.2 design

The original `floorp-hotfix-design-v0.2.md` file is not present in the
repository or in the merged FeatureHost branches visible to this session. This
section reconstructs the operative design from the merged implementation, README
files, and merged PR summaries. If the original document is recovered,
differences should be reconciled before implementation begins.

### Security and trust model

1. FeatureHost packages are trusted core code, not third-party extensions. The
   system-principal `Cu.Sandbox` provides lifecycle separation and cleanup
   ownership; it is not a security boundary for untrusted source.
2. Package bytes are source-inert until explicitly installed and activated.
   Verification, download, cache storage, and staging must not evaluate source.
3. The signed v1 envelope is canonical compact JSON with fixed property order.
   It carries `formatVersion`, `keyId`, a signed manifest, exact UTF-8 source,
   and an Ed25519 signature over `floorp-feature-package:v1\n` plus canonical
   signing data.
4. The signed manifest binds the exact source byte count and SHA-256, feature
   ID, opaque version label, monotonic release sequence, host schema/build,
   runtime BuildIDs, and declared capabilities.
5. Verification is always performed against a caller-owned current policy:
   feature ID, host schema/build, runtime BuildID, allowed capabilities, minimum
   release sequence, and trusted keys. Verification output is detached immutable
   data and is not an execution-authority token.
6. Cache reads re-verify the exact persisted envelope bytes against the current
   policy every time. Cached bytes, prior verification results, journal entries,
   and package filenames do not grant trust.
7. Activation must enforce the host/runtime compatibility tuple and an explicit
   host capability allowlist before evaluation.
8. Production trust keys, arbitrary package sources, arbitrary remote imports,
   dynamic script source from pages, feature-provided renderers, privileged
   objects, markup injection, and feature-controlled network access are outside
   the package contract.

### Lifecycle and durable recovery model

1. Supported operations are install, enable, disable, update, rollback, and
   startup recovery. Transactions carry a transaction ID, expected state
   revision, operation descriptor, target digest when applicable, and a
   normalized request fingerprint.
2. The lifecycle journal is schema 2. It records desired enabled intent,
   selected and rollback identities, build-qualified health proofs, state
   revision, pending transaction state, one attempt episode, blocked/quarantine
   state, and bounded recent outcomes.
3. Before mutation, the host persists a strict before snapshot. Update recovery
   uses durable `PREPARED`, `OLD_STOPPED`, and `CANDIDATE_READY` phases plus the
   terminal `committed_pending_publish` publication state.
4. An attempt episode is shared by startup and interrupted operations, allows at
   most two distinct candidate digests, records evaluation before sandbox
   execution, and records preflight rejection before fallback. Only `succeeded`
   and `failed_restored` close an episode.
5. Recovery preserves the original transaction, refuses stale build proofs,
   treats durable disable intent as authoritative, and leaves durable quarantine
   blocked without automatic repair.
6. Schema-1, malformed, incompatible, or internally inconsistent records fail
   closed before fixture or package evaluation.
7. Exact previously healthy rollback references may restore service without
   lowering the release high-water mark. Rollback must not become a downgrade
   oracle for unsigned or superseded bytes.
8. Infrastructure failure is distinct from candidate rejection. Provider, cache,
   or journal failures freeze normal operations and must not be converted into
   silent legacy fallback or uncontrolled retries.
9. `ResourceScope` revokes synchronously. Abort reaches managed tasks before
   deactivation; hooks, resources, window scopes, tasks, and sandbox teardown
   drain under one bounded stop deadline. Stale generation effects are rejected.
10. Quarantine is preferred over uncertain cleanup or uncertain publication. A
    cleanup failure must not silently restore legacy behavior when ownership of
    the replacement is uncertain.

### Window, HUB, and application-menu model

1. Activation snapshots the finite eligible window set W0 before evaluation.
   Later windows are admitted only after terminal publication and bounded core
   `attachWindow` success.
2. Eligible windows are normal browser windows: `navigator:browser`, visible
   toolbar, non-private, and not a Web Panel. Private windows remain outside the
   migrated feature surface.
3. Closing a window detaches only that window generation child scope; it does
   not enter the management transaction queue.
4. HUB descriptors are bounded JSON data. They may declare canonical
   `/extensions/{featureId}/{localId}` routes, localization keys, optional
   navigation metadata, and the fixed `message` view with bounded scalar
   interpolation parameters.
5. HUB descriptors cannot provide markup, renderers, callbacks, privileged
   objects, external URLs, or feature-data writes.
6. Parent-owned WindowGlobal discovery and Window Actors validate current
   top-level documents, window eligibility, origins, request IDs, connection
   nonces, host epochs, HUB revisions, and acknowledgements. Actor registration
   or a same-origin URL alone is not parent authority.
7. Publication and removal are acknowledgement gated. If a descriptor disappears
   while its URL remains open, the page renders an unavailable view at that URL
   rather than redirecting or showing stale content.
8. The application-menu contract uses bounded registry state, generation leases,
   readiness acknowledgements, owner/connection checks, and exact command
   fencing. UI IDs, localization keys, placement, and user-visible commands must
   remain compatible with the legacy item.

### Package cache and acquisition model

1. The profile-local cache is bounded to 32 envelopes per feature and 1 MiB per
   envelope. Writes are create-only staged writes followed by a no-overwrite
   publication move and final re-verification.
2. Corrupt, unknown, or unsafe cache entries are rejected and preserved; the
   cache does not silently evict or overwrite them.
3. Acquisition is bounded HTTPS for a core-selected endpoint: no credentials, no
   redirects, fixed monotonic deadline, bounded streamed length, bounded
   concurrency, exact byte verification, and normalized failure codes.
4. Downloading alone does not write lifecycle state, advance release high-water,
   evaluate source, or activate a package. The caller must explicitly stage,
   install, and enable through the lifecycle facade.
5. These filesystem and network checks do not claim protection against every
   same-user replacement race, multiprocess access, power-loss boundary, or OS
   specific filesystem behavior.

### v0.2 acceptance cases

The numbering below is the numbering referenced by the existing README. The
status column describes the current local prototype evidence, not Daylight or
release acceptance.

| #  | Design case                                       | Current local slice status                                                                                                                                                                                          |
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
| 17 | private-mode existing feature migration           | Deferred; no general migration exists. Daylight scope must not silently change private-window behavior.                                                                                                             |
| 18 | fifty-update session                              | Native test compares resource, window-scope, task, and timer baselines and fresh wrappers across 50 updates.                                                                                                        |
| 19 | profile/data compatibility                        | Deferred; no existing feature data is touched. Daylight scope must preserve this invariant or close the case explicitly.                                                                                            |
| 20 | terminal write after publish                      | Before/after-replace fault paths preserve durable success when present and block the current runtime.                                                                                                               |
| 21 | new request / lost response / txId reuse / expiry | Native: detached replay; 32 archived + last persist on reopen; retry unknown/no effects; current-revision tx works.                                                                                                 |
| 22 | host/runtime build tuple change                   | Package compatibility metadata and rollback health proof are separately exact-tuple gated.                                                                                                                          |
| 23 | startup fallback / crash boundary                 | Linux process kills cover committed update publication and fallback recovery; other crash models remain open.                                                                                                       |

## Proposed Daylight boundary

### Enable in Daylight

Daylight should enable only this production-shaped slice:

1. one allowlisted feature, `hub-panel-menu`;
2. one core-owned signed package catalog for that feature;
3. automatic startup of that feature only after the channel/build gate passes,
   using a bundled baseline package before any network update is required;
4. bounded HTTPS acquisition of later packages from `features.floorp.app`;
5. exact signed-package verification against an embedded Daylight trust policy;
6. install, update, enable, disable, rollback, startup recovery, quarantine, and
   legacy fallback through the existing M0/M3 lifecycle invariants;
7. HUB and app-menu surfaces needed by `hub-panel-menu` in eligible normal
   windows;
8. a user-visible experimental-feature control that can disable the experiment,
   plus a reset/repair action limited to FeatureHost-owned state;
9. diagnostics sufficient to answer: channel gate result, selected digest,
   desired state, health state, quarantine reason, last outcome, package source
   endpoint class, and whether legacy fallback is active.

Private windows should initially keep the existing legacy behavior. That is a
deliberate Daylight boundary, not a completed design case 17. The visible result
must be compatibility of the menu item and command, not migration of private
window ownership.

### Baseline package inclusion and offline behavior

The first-run choices are:

| Approach                                                       | Benefits                                                                                                                                                                                                                             | Costs and risks                                                                                                                                                                                                          |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bundle a signed baseline package in the Daylight browser build | First launch and offline use are deterministic; startup recovery can be tested before network distribution exists; rollback always has a known baseline; matches the v0.1 direction that standard features remain available offline. | Browser/package signing must coordinate an exact artifact; a stale baseline can be superseded only by higher-sequence signed packages; package size and build provenance increase slightly.                              |
| Do not bundle a package                                        | The first implementation is simpler and no baseline can become stale; offline or endpoint failure simply leaves the legacy menu.                                                                                                     | The experiment may never activate for offline users or during endpoint outage; behavior differs between otherwise identical installs; D3 cannot prove production-shaped startup without either a test-only bypass or D4. |

Recommendation: bundle a baseline signed `hub-panel-menu` package in Daylight
builds. The bundled bytes must not bypass normal policy: they are exact signed
v1 envelope bytes, verified against the same embedded Daylight trust policy,
host/runtime tuple, capability allowlist, and release-sequence rules before any
activation. If bundled bytes are absent, corrupt, incompatible, or untrusted,
the build must evaluate nothing and keep the legacy menu.

The baseline package should be produced by the approval-gated signing flow as an
immutable artifact. The browser packaging workflow consumes that artifact by
exact artifact identity and digest; the private signing key is not present in
the browser packaging job. Network distribution is then responsible for newer
packages, not for making the first experiment usable.

This also defines the D3/D4 ordering: D3 uses the bundled production-shaped
baseline provider, plus controlled locally signed fixtures in tests, and does
not depend on network distribution. D4 adds update discovery and acquisition for
later packages.

### Keep dev/test-only

The following must not become active in Daylight merely because it is a beta or
Daylight build:

- the M0 pinned sample host and its pinned fixture catalog;
- `createM0FeatureHostForTests`, `createSignedFeatureHostForTests`, reopen
  factories, UUID test roots, write-fault hooks, window exclusion hooks, and
  cleanup probes;
- `nora.dev.hub_menu_feature` and `nora.dev.hub_menu_manual_host` as positive
  production/Daylight enablement authorities;
- loopback HTTP HUB authorization, `nora.dev.allow_http_loader`, development
  Settings ports, HMR, and Vite dev-server loading;
- test-only downloader diagnostics and test-only CA installation;
- arbitrary caller-selected package URLs, local unsigned packages, or caller
  supplied trusted keys;
- generic migration of other existing features, private-window migration, and
  replacement of the production feature loader;
- acceptance claims for BFCache, heap-leak freedom, power loss, multiprocess
  cache access, or all-platform filesystem behavior until separately proven.

### Prerequisites before public Daylight

These items are prerequisites even though the earlier PRs correctly left the
larger production versions out of scope:

1. **Branch/provenance prerequisite.** Bring `starlight` up to date with `main` and
   use a protected integration/release branch or an explicitly reviewed
   equivalent control for public Daylight builds. The current 110-commit gap is
   large enough to invalidate packaging and behavioral assumptions.
2. **Daylight build route.** Add a stable-v2-like experimental provenance mode
   rather than using `legacy` for public artifacts. It must bind the exact
   Floorp source SHA, exact Runtime artifact provenance, expected BuildID,
   channel, platform, signing outcome, and package artifact identity. `legacy`
   beta builds are acceptable only as local or validation smoke artifacts.
3. **Daylight publication route.** Add an explicit validation-then-publish path
   with an approval environment, exact artifact revalidation after approval,
   rolling pre-release tagging, update XML generation, and a documented rollback
   or stop-publish procedure. Do not reuse the production release workflow by
   weakening its default-branch or release-channel checks.
4. **Daylight trust roots.** Generate separate Daylight-specific Ed25519 key
   pairs for package signing and distribution-manifest signing. Embed only the
   public keys and policies in the browser. Keep private keys out of source and
   artifact output, store them in the organization secret store, and use each
   only from its approval-gated workflow. Production release keys remain
   separate.
5. **Rotation and revocation floor for Daylight.** Dynamic production-grade key
   rotation/revocation can remain deferred, but Daylight needs a written floor:
   release-sequence high-water never decreases; compromised or superseded keys
   are removed in a new Daylight browser build; the package endpoint can stop
   serving new manifests; and a signed empty/disabled manifest or browser update
   is the emergency path. If this floor is not accepted, public Daylight should
   not ship FeatureHost packages.
6. **Minimal distribution service.** Use the new fixed endpoint
   `https://features.floorp.app` rather than arbitrary URLs. It will be a
   deployment-dedicated Cloudflare Pages project in the existing Cloudflare
   account, intentionally separate from the normal browser-update deployment
   (`updates.floorp.app` and the Floorp-Updates repository). It must serve the
   signed manifest and package bytes directly: the current acquisition contract
   rejects redirects, so a normal GitHub `releases/download/...` URL is not
   acceptable unless the no-redirect security invariant is deliberately
   redesigned. The manifest is signed, package hashes are exact, partial asset
   replacement fails closed, and the client treats transport data as untrusted.
   A richer service is required for general availability, not for this narrow
   experiment.

   Human setup tasks outside the code PRs are: create the dedicated Cloudflare
   Pages project; attach and verify the `features.floorp.app` custom domain;
   choose the deployment mechanism and production branch/project separation;
   create least-privilege deploy credentials limited to that project; create the
   GitHub approval environment and store those credentials only there; configure
   cache behavior so package objects are immutable while manifests are
   revalidated; and document who can purge, roll back, or disable the
   deployment.
7. **Cross-platform and user recovery evidence.** Before public announcement,
   Windows and macOS need real install/startup/update/disable/rollback smoke,
   Linux x86_64 needs the full matrix, Linux aarch64 needs at least packaging
   and startup smoke if it will be published, and keyboard/visual/high-contrast
   plus basic screen-reader smoke must be recorded. Full assistive-technology
   certification remains a release-channel prerequisite, not a Daylight blocker.

## Proposed enablement decision

Do not use `nora.startup.mode` as production authority. It is a preference and
can be changed by a user or test harness. Use it only for the existing dev/test
development environment.

Introduce one central runtime classifier, for example
`FeatureHostRuntimeGate.sys.mts`, with a decision shaped like:

```text
if compiledFeatureHostDaylight != true:
    productionFeatureHost = false
else if AppConstants.MOZ_UPDATE_CHANNEL != "beta":
    productionFeatureHost = false
else if featureId not in embeddedDaylightAllowlist:
    productionFeatureHost = false
else if embeddedDaylightPolicy does not verify the exact package:
    productionFeatureHost = false
else:
    productionFeatureHost = true
```

Required properties:

1. `compiledFeatureHostDaylight` is a compile-time artifact produced only when
   the packaging input selects Daylight. It is not read from an environment
   variable or preference at runtime.
2. `AppConstants.MOZ_UPDATE_CHANNEL` is baked into the Runtime. The first
   Daylight wave may keep the existing internal channel value `beta` to avoid
   update-transport churn; the user-facing name remains Daylight. If the channel
   is later renamed to `daylight`, the gate must change in the same build as the
   update infrastructure.
3. Release builds compile the flag false and have update channel `release`.
   Either fact alone must be sufficient to deny activation. Setting prefs such
   as `nora.startup.mode`, `nora.dev.hub_menu_feature`, or any future positive
   FeatureHost pref must not override either fact.
4. Daylight uses negative-only user control. A pref such as
   `nora.featurehost.daylight.hub-panel-menu.disabled` may disable or postpone
   activation, but no positive pref may create activation authority. The
   Settings toggle writes only this negative state and revokes/stops the active
   generation through the lifecycle API where possible.
5. The signed package policy is embedded. Endpoint selection, trusted public
   key, feature ID, capability allowlist, host schema/build, runtime BuildID,
   and minimum release sequence are core-controlled and are not user prefs.
6. Module-evaluation-time latching may remain for channel identity, but the
   negative disable control should be observed or checked before activation so
   that disabling does not depend on a restart. Restartless disable is one of
   the behaviors Daylight is meant to prove.
7. Release behavior is fail-closed and inert: no package download, no cache or
   journal creation, no source evaluation, no HUB registration change, and no
   legacy behavior change.

### Compile-time Daylight flag propagation

The build flag must become part of the packaged JavaScript, not a runtime input.
Concretely:

1. In `package.yml`, when `inputs.beta` is true, export
   `NORA_FEATURE_HOST_DAYLIGHT=true` before both
   `feles-build build --phase before-mach` and `--phase after-mach`. Release
   package invocations leave it unset or set it explicitly to `false`.
2. `tools/src/builder.ts` validates the input. Absent and `false` mean false,
   `true` means true, and every other value fails the build. It forwards the
   result to the `bridge/loader-modules` `tsdown` command as
   `--env.NORA_FEATURE_HOST_DAYLIGHT=true` or
   `--env.NORA_FEATURE_HOST_DAYLIGHT=false`, using the same CLI mechanism
   already used for `--env.__BUILDID2__` and `--env.__VERSION2__`.
3. The central FeatureHost gate reads this expression in source:

   ```ts
   import.meta.env.NORA_FEATURE_HOST_DAYLIGHT;
   ```

   The production bundler must replace it with a literal boolean in the emitted
   system modules. Dev/test builds may compile the literal false unless a local
   build explicitly opts into Daylight simulation; the existing dev/test mode
   behavior remains independent.
4. Runtime environment variables and preferences are never consulted by the
   gate. The GitHub Actions variable is only a build input and must not be
   copied into prefs, runtime shells, or package metadata as authority.
5. Packaging verification inspects either the emitted module or observed runtime
   behavior: Daylight artifacts contain/pass the compiled Daylight gate, while
   release artifacts fail closed even when the workflow input or user prefs are
   malformed.

### Disable and recovery requirements for Daylight

Public Daylight needs all of the following:

1. **Visible disable.** Settings exposes an experimental FeatureHost control for
   `hub-panel-menu`. Turning it off records durable disable intent, stops the
   active generation through the lifecycle API, removes the experimental menu
   contribution in eligible windows, and leaves the legacy item available.
2. **Automatic fallback.** Package verification failure, corrupt journal/cache,
   candidate preflight failure, candidate activation failure, or build tuple
   mismatch evaluates nothing new and either restores a currently healthy
   rollback generation or leaves the legacy menu in place.
3. **Crash-loop bound.** Interrupted attempts remain limited to two candidate
   digests. Repeated crashes or failed health proofs quarantine rather than
   retrying forever.
4. **Reset/repair.** Settings or a support-facing recovery path can remove only
   FeatureHost-owned journal/cache roots for `hub-panel-menu` after explicit
   confirmation. It must not delete unrelated profile data and must report if
   cleanup cannot be proven.
5. **Emergency channel control.** The signed distribution manifest can stop
   offering the package, and a fixed Daylight browser build can remove the trust
   root or raise the minimum release sequence. This is the Daylight-level
   substitute for production-grade dynamic revocation.
6. **No private-window surprise.** Private windows continue to use the legacy
   item. If that limitation becomes visible in a way users perceive as broken,
   the experiment is disabled rather than partially migrated.

## Milestones

Each Floorp implementation milestone is one PR targeting `starlight`, except D5b,
which is explicitly a separate Floorp-Updates PR. None of these PRs should be
opened until this plan is approved; D5b additionally requires its own approval
before a Floorp-Updates PR is opened. Workflow and repository-setting changes
described here are proposals only until explicitly approved.

### D0 — Catch up and protect the integration base

**Depends on:** approval of this plan.

**Scope:** one integration PR that merges or rebases current `main` into the
FeatureHost base for `starlight`, resolving conflicts without changing FeatureHost
semantics. Separately, before public artifacts, protect the branch or establish
the approved equivalent release control. This milestone does not publish or
merge into `main`.

**Acceptance criteria:**

- the resulting branch contains the FeatureHost history and current `main`;
- conflict resolutions are enumerated in the PR body;
- existing FeatureHost host/browser tests pass or any pre-existing failure is
  demonstrated on the pre-integration base;
- no Daylight activation, workflow publication, or release-channel behavior is
  introduced.

**OS validation:** no new runtime behavior. Run the Linux host suite and the
relevant Linux browser/native regression after conflict resolution. Windows and
macOS are not required for this integration PR.

### D1 — Central channel/build runtime gate

**Depends on:** D0.

**Scope:** add the centralized runtime classifier and compile-time Daylight flag
plumbing; convert FeatureHost/HUB/hub-panel-menu selection away from positive
prefs as production authority. Preserve current dev/test behavior. Release
remains inert.

**Acceptance criteria:**

- release-shaped build with arbitrary positive prefs performs no download,
  creation, evaluation, or activation;
- Daylight-simulated build gate passes only when the compile-time flag and baked
  update channel are both correct;
- dev/test startup selection matrix remains compatible with existing M3e pinned,
  manual, and legacy rows;
- private windows still select legacy behavior;
- the gate has regression tests for pref mutation after module load and for
  missing/mismatched channel identity.

**OS validation:** Linux x86_64 host tests, FeatureHost browser targets, and the
M3e startup matrix. Windows/macOS are logic review only until a Daylight build
exists.

### D2 — Daylight trust root and signing policy

**Depends on:** D1 and approval of key custody.

**Scope:** embed a Daylight-specific public trust root and policy binding;
extend package signing tooling/workflows to produce Daylight experimental
packages with approval-gated private-key use. Do not use production trust roots
or expose private keys in the repository.

#### Package signing order and BuildID authority

Signed package manifests carry `runtimeBuildIds`, and verification compares them
with `Services.appinfo.appBuildID`. That runtime value comes from the Runtime
artifact's `floorp-application.ini`. In the v2 `package.yml` path the input
`expected_build_id` is authoritative: it is validated as a 14-digit UTC
timestamp, checked against the Runtime workflow run creation time, and then
checked exactly against `floorp-application.ini` before packaging.

Therefore the signing order for bundled packages is fixed:

1. build and validate all Runtime artifacts for every platform intended for the
   Daylight wave;
2. collect the exact authoritative Runtime BuildID and immutable Runtime
   artifact identities/digests for those platforms;
3. run the approval-gated Daylight package-signing workflow before Floorp
   browser packaging, passing that exact BuildID as a signing input and writing
   it into `runtimeBuildIds` without guessing or reuse;
4. only then run Floorp packaging, which consumes the signed baseline package by
   exact artifact identity and digest.

If the first wave ever uses platform artifacts with different authoritative
BuildIDs, the signing input must be the exact per-platform set and
`runtimeBuildIds` must contain each required value. Do not sign a package before
the Runtime artifacts exist, do not infer a future BuildID, and do not reuse a
package signed only for an older Runtime.

Whenever Runtime is rebuilt, the Daylight release owner or a delegated release
engineer must re-sign every actively distributed feature package for the new
BuildID using the proposed approval-gated `feature-package-sign-daylight`
workflow. The required order is: Runtime artifacts first; package re-signing
second; Floorp browser packaging with the new bundled baseline third; Daylight
browser-update publication fourth; distribution-manifest publication for the new
packages last or atomically with that browser update. Browser publication must
wait for the matching signed baseline. The first wave does not rely on overlap,
although a transition package may include both old and new BuildIDs in
`runtimeBuildIds` if that is deliberately tested.

**Acceptance criteria:**

- packages signed by the Daylight package-signing key verify only under the
  Daylight package policy;
- wrong key, wrong feature, wrong host/runtime tuple, disallowed capability, low
  sequence, sequence equivocation, malformed envelope, or tampered source fails
  closed with zero evaluation;
- rollback to an exact previously healthy package does not lower high-water;
  rollback to superseded or unproven bytes is rejected;
- private key material is absent from source, artifacts, logs, and test output;
- the signing flow emits an immutable baseline package artifact with an exact
  digest suitable for later browser packaging consumption;
- the signing job records and revalidates the exact authoritative Runtime
  BuildID and Runtime artifact identities/digests; a missing, malformed, stale,
  or mismatched BuildID fails before signing;
- the operational runbook names the responsible release owner/delegate, the
  signing workflow, required inputs, re-signing order, and publication order
  relative to the Daylight browser update;
- key custody, rotation, compromise, and emergency removal steps are documented.

**OS validation:** Linux x86_64 native package/lifecycle tests. Portable
verifier unit tests run in the host suite. Windows/macOS-specific validation is
deferred to D6 because the verifier is platform-neutral JavaScript/WebCrypto.

### D3 — Production-shaped Daylight startup, disable, rollback, and recovery UX

**Depends on:** D2.

**Scope:** replace the dev/test-only manual/pinned selection for the one
allowlisted feature with production-shaped startup in Daylight. Add the bundled
baseline package provider, the experimental Settings control, and the
FeatureHost-only reset/repair path. Keep the existing production loader
otherwise unchanged. This milestone does not require or add network
distribution.

**Acceptance criteria:**

- a clean Daylight profile verifies and starts the bundled signed baseline
  `hub-panel-menu` package while offline;
- the bundled bytes are verified through the same policy path as downloaded
  bytes and do not receive execution authority merely because they were shipped
  in the browser;
- absent, corrupt, incompatible, or untrusted bundled bytes evaluate nothing and
  leave the legacy menu in place;
- a release-shaped build with the same profile and same positive prefs remains
  legacy and inert;
- tests use controlled locally signed fixtures through the production-shaped
  bundled-package provider interface, not the D4 network endpoint and not a
  positive user pref;
- disabling is restartless where lifecycle state permits, durable across
  restart, and never resurrects stale menu nodes or handlers;
- rollback restores a verified healthy generation or disables safely when no
  such generation exists;
- corrupt selected cache with a verified rollback restores rollback; corrupt
  cache without a candidate quarantines with zero evaluations and no stale menu;
- reset/repair removes only resettable FeatureHost roots, preserves the D4
  distribution-manifest high-water mark, and reports unproven cleanup;
- after a simulated Runtime BuildID change, installed packages whose
  `runtimeBuildIds` do not include the new `Services.appinfo.appBuildID`
  evaluate nothing; when the bundled baseline matches the new BuildID, startup
  can still use that bundled baseline, and when it does not match the legacy
  menu remains in place;
- private windows retain the legacy command behavior;
- malformed journal/cache state does not crash startup or write over evidence.

**OS validation:** Linux x86_64 adaptation of the 30-case M3e matrix, including
offline first start, restart/reopen, real menu click, update, rollback, broken
candidate recovery, disable/re-enable, close, and final cleanup. Add visual
keyboard-focus smoke on Linux. Windows/macOS remain pending until D6.

### D4 — Signed distribution manifest and fixed `features.floorp.app` acquisition

**Depends on:** D3.

**Scope:** define and implement the Daylight package manifest client and the
minimum publishing contract for the new fixed endpoint
`https://features.floorp.app`. A concrete initial shape is:

```text
https://features.floorp.app/daylight/v1/manifest.json
https://features.floorp.app/daylight/v1/packages/{featureId}/{packageSha256}.json
```

The endpoint must serve bytes directly without redirects. It will be backed by a
deployment-dedicated Cloudflare Pages project, separate from
`updates.floorp.app` and Floorp-Updates. The signed distribution manifest is
separate from the signed package-envelope manifest: it selects publication
state, exact package location, and exact package hash, but cannot widen feature
identity, capabilities, compatibility, or trust roots.

#### Distribution-manifest rollback resistance and key separation

The distribution manifest must carry a dedicated positive integer
`distributionSequence`, independent from each package's `releaseSequence`. The
client persistently records the highest accepted distribution sequence in
FeatureHost-owned durable state. A lower sequence is rejected. An equal sequence
is accepted only when the canonical payload/hash is identical; different bytes
at the same sequence are equivocation and fail closed. The high-water mark never
decreases when a cache entry, CDN object, or manifest disappears. If durable
high-water state cannot be read or written safely, network distribution fails
closed while bundled/already healthy local state remains governed by the package
lifecycle rules. The high-water record is outside the resettable roots; if it is
missing or unreadable after reset, network distribution fails closed rather than
restarting acceptance from zero.

An optional `expiresAt` may be added as defense in depth, but expiry is not a
substitute for the monotonic sequence. Expired or malformed manifests do not
lower the high-water mark and cannot re-enable distribution. An emergency empty
or disabled manifest must itself carry a newer `distributionSequence`; once it
is accepted, replaying an older active manifest from cache or an intermediary
must not resume publication or activation.

Use a separate Daylight distribution-manifest signing keypair rather than the
package signing keypair. The browser embeds both public keys and distinct
policies. The package key signs package envelopes; the distribution key signs
only publication state. This separation limits either key's operational power:
the distribution key cannot alter package identity, source, capabilities, or
compatibility, and the package key cannot by itself alter publication state.
Both private keys live in separate approval-gated workflows.

Human setup tasks outside this code PR are: create the Cloudflare Pages project;
attach and verify `features.floorp.app`; choose the deployment mechanism and
production project separation; create least-privilege deploy credentials limited
to that project; create the GitHub approval environment and store credentials
only there; configure immutable package-object caching and manifest
revalidation; and document purge, rollback, and disable ownership.

`experiments/experiments.json` remains the Flasco population/variant assignment
mechanism for client features; the FeatureHost distribution manifest instead
controls signed package availability and version selection, and a Flasco
assignment must never override the channel, build, signature, or negative user
disable gate.

**Acceptance criteria:**

- manifest signature, feature ID, channel, host/runtime tuple, release sequence,
  package URL host/path shape, and package SHA-256 are all validated;
- only `features.floorp.app` package/manifest locations matching the core path
  contract are accepted;
- redirects, credentials, cookies, authorization headers, referrer leakage,
  arbitrary URLs, oversized bodies, stalled streams, corrupt bytes, and partial
  asset replacement fail closed;
- download alone remains inert; explicit stage/install/enable is required;
- offline or unpublish state leaves the currently healthy bundled or previously
  installed selection untouched;
- a disabled/empty manifest stops new activation without deleting evidence or
  corrupting rollback state;
- after a higher-sequence disabled/empty manifest has been accepted, replaying
  an older active manifest from client cache or an intermediary does not resume
  distribution or activation;
- lower distribution sequences, different bytes at the same sequence, expired
  manifests, malformed expiry fields, and unreadable high-water state fail
  closed for network distribution;
- a package signed by the package key but published by the wrong distribution
  key is rejected, and a distribution manifest signed by the package key is
  rejected;
- publishing uses an approval-gated workflow and exact artifact identity; no
  public setting is changed by the code PR itself;
- deploy logs and artifacts do not contain Cloudflare credentials or signing
  secrets.

**OS validation:** Linux x86_64 loopback HTTPS fixture and native lifecycle
composition. Portable host tests cover parsing and policy. Real
`features.floorp.app` endpoint smoke is part of D5/D6 after the deployment route
exists.

### D5a — Floorp experimental build, provenance, and publish validation

**Depends on:** D0 branch control, D1-D4 code, and explicit approval to change
Floorp workflow definitions.

**Scope:** add a stable-v2-like `experimental-v2` or equivalent provenance mode,
wire `beta`/Daylight packaging to compile the Daylight flag and consume the
exact signed baseline package artifact, and add the Floorp-side
validation-then-publish path for Daylight. This includes `package.yml`,
provenance binding, validation evidence, and the handoff contract for browser
update metadata. It does not include the Floorp-Updates writer. Do not weaken
production release checks. Do not publish a Daylight release in this PR.

The Floorp-side Runtime/signing/package order must be explicit:

1. all Runtime artifacts for intended platforms are built and validated;
2. the exact authoritative Runtime BuildID and immutable Runtime artifact
   identities/digests are passed to the approval-gated signing workflow;
3. the signing workflow re-signs the baseline and every actively distributed
   `hub-panel-menu` package for that BuildID before Floorp packaging;
4. Floorp packaging consumes the exact signed baseline artifact and embeds it;
5. Daylight browser update publication waits for those signed artifacts and the
   browser package containing the matching bundled baseline;
6. feature-package manifest publication follows or is atomic with the browser
   update, so the expected gap after a browser update is bounded and the bundled
   baseline covers it.

**Acceptance criteria:**

- public Daylight artifacts cannot be produced with `legacy` mode;
- `experimental-v2` binds exact Floorp SHA, exact Runtime artifact identity,
  authoritative Runtime BuildID, channel, platform, signing status, baseline
  package artifact identity, and output artifact identity;
- the signing job runs after the Runtime artifacts and before Floorp packaging;
  Floorp packaging rejects missing, stale, mismatched, or unauthenticated
  baseline package artifacts;
- release packaging still rejects Daylight inputs; Daylight packaging rejects
  release-channel identity;
- validation-only runs produce all intended platform artifacts or explicitly
  exclude a platform from the first publication;
- generated browser update metadata follows the approved Daylight feed contract,
  while feature-package metadata points only to `features.floorp.app`;
- immediately after a simulated Daylight browser update, installed packages
  signed only for the previous Runtime BuildID are compatibility-rejected and
  evaluate nothing, while the newly bundled baseline signed for the current
  Runtime BuildID remains usable; if that bundled baseline is absent or
  incompatible, the legacy menu remains available;
- the workflow runbook states that every Runtime rebuild requires re-signing
  active feature packages before the corresponding browser update is published;
- post-approval revalidation detects artifact replacement;
- publish, stop-publish, and rollback runbooks are included;
- repository environment/protection changes and Cloudflare setup are listed as
  human actions, not silently assumed.

**OS validation:** workflow validation builds for Windows x86_64, Linux x86_64,
macOS universal, and Linux aarch64 if that platform will be published. Artifact
metadata and branding/channel inspection on every built platform. Behavioral
install testing is D6.

### D5b — Floorp-Updates Daylight v2 writer

**Depends on:** approval of the D5a browser-update metadata contract and
separate explicit approval to open a Floorp-Updates PR. It is not part of the
`starlight` PR series.

**Repository and approval boundary:** this milestone belongs to
`Floorp-Projects/Floorp-Updates`. Do not open that PR until the user approves
D5b separately. Any required Floorp-Updates branch protection, environment,
deploy-credential, or Cloudflare permission changes are human actions after
approval, not assumptions in the Floorp PR.

**Scope:** implement the new exact-path Daylight v2 writer for
`updates.floorp.app/browser/beta/`, plus tests extending
`scripts/stable-update-v2_test.ts` coverage. The writer consumes the D5a
metadata contract and writes only the Daylight beta endpoints. It must not
reactivate or broaden the legacy delivery workflow.

Recommended feed design: restore `updates.floorp.app/browser/beta/` rather than
continuing to point at GitHub `releases/download/beta/` or reusing
`browser/rc/`:

- Floorp-Updates historically served `browser/beta/` as “Update Floorp Daylight”
  until 2025-02, moved that feed to `browser/rc/` on 2025-05-24, and deleted
  `beta/`; the last `rc/` update is 11.30.0 from 2025-08;
- keeping the Daylight browser feed in Floorp-Updates reuses the existing update
  host and separates browser-update ownership from feature-package ownership;
- `browser/beta/` matches the baked update channel `beta`, while `rc/` already
  has a different meaning and should not be overloaded;
- a separate hostname is not necessary for the first Daylight wave.

If this recommendation is accepted, `package.yml`/D5a metadata should use
`updates.floorp.app/browser/beta/` with directory-style suffixes such as
`WINNT/x86_64/`, `Linux/x86_64/`, `Linux/aarch64/`, and `Darwin/x86_64/` instead
of the flattened GitHub asset names currently used for
`releases/download/beta/`.

**Acceptance criteria:**

- the legacy delivery workflow invariant does not change: legacy generation
  still cannot write `stable`, `rc`, or `beta`, and
  `scripts/stable-update-v2_test.ts` keeps proving that;
- the new writer uses exact `browser/beta/<platform>/<arch>/update.xml` paths
  and a Daylight-owned state file, never broad repository staging;
- stable and rc endpoints are byte-identical unless their own approved workflows
  change them;
- serialized writer concurrency, immutable input artifact identities, base-SHA
  drift rejection, no broad `git add`, no rebase-onto-drift behavior, and exact
  pushed-SHA deployment are covered by tests;
- metadata validation rejects channel/platform/version/BuildID/artifact digest
  mismatches and partial platform sets unless an explicit platform exclusion is
  approved;
- dry-run output proves the exact files that would change before any approval;
- deploy credentials are scoped to the Floorp-Updates deployment path and never
  appear in logs or artifacts;
- rollback/stop-publish means writing a newer approved Daylight state, not
  manually editing deployed files.

**OS validation:** Floorp-Updates host tests and workflow validation on Linux.
End-to-end browser update behavior is validated from install artifacts in D6 on
Windows x86_64, macOS universal, Linux x86_64, and Linux aarch64 if published.

### D6 — Cross-platform release-candidate evidence and hardening

**Depends on:** D5a validation artifacts; end-to-end browser-update feed
validation also depends on D5b.

**Scope:** fix only defects found by cross-platform candidate validation and add
the evidence needed before the first public Daylight announcement. This PR may
include small hardening fixes but no new feature scope.

**Acceptance criteria:**

- Linux x86_64: full lifecycle/process recovery matrix, restart/reopen,
  disable/rollback/quarantine, acquisition failure, real menu click, and shared
  profile preservation pass;
- Windows x86_64: install or unpacked artifact startup, channel/branding check,
  release hard-denial control, signed activation, update, rollback, disable,
  restart, and menu smoke pass;
- macOS universal: the same smoke matrix passes on at least one supported macOS
  version, including notarized/signed artifact behavior when signing is enabled;
- Linux aarch64: if published, startup/channel/signed activation/disable smoke
  passes; if not validated, the platform is excluded from the Daylight publish;
- keyboard focus, visible focus, high-contrast visual smoke, and one basic
  screen-reader smoke per supported desktop OS are recorded;
- BFCache remains either disproven/fixed or explicitly documented as a known
  limitation that cannot corrupt FeatureHost state;
- no general existing-feature migration or production loader replacement is
  claimed.

**OS validation:** this milestone is the cross-platform gate. Linux x86_64 is
the full-evidence platform; Windows and macOS are required smoke platforms;
Linux aarch64 is required if published.

## Expansion beyond the first feature

`hub-panel-menu` is the first proof surface, not the end state. FeatureHost
should expand in waves ordered by migration risk rather than by convenience:

1. **Wave 1:** one stateless or nearly stateless core-owned UI surface with no
   private-window ownership and no existing user-data migration. This is
   `hub-panel-menu`.
2. **Wave 2:** another core-owned UI surface whose state is bounded and whose
   private-window behavior can remain explicitly unchanged or be fully migrated.
3. **Wave 3:** features with existing profile data or downgrade-sensitive state.
4. **Wave 4:** features with broader capabilities, network access, or deeper
   loader integration.

Candidate order should be decided from a written scorecard: user-visible blast
radius, capabilities required, coupling to the legacy loader, private-window
coupling, profile/data ownership, downgrade and rollback impact, platform
differences, test reproducibility, accessibility surface, and the value of
restartless update or rollback for that feature.

Before a second or later feature is added, all of these conditions are required:

- the feature has a bounded core-owned package catalog, capability allowlist,
  trust policy, UI/disable surface, diagnostics, and recovery story independent
  of the previous feature;
- design case 17 is either closed by real private-window migration or explicitly
  waived for that feature with tests proving private behavior is unchanged and
  users cannot see divergent ownership;
- design case 19 is closed for every existing data store the feature touches:
  reads and writes are compatible, downgrade/rollback behavior is defined,
  migrations are reversible or deliberately one-way with user-visible policy,
  and rollback never corrupts or deletes data owned by the legacy
  implementation;
- update, disable, rollback, corrupt-cache, corrupt-journal, crash-recovery,
  restart, and new-window tests exist at the same standard as the first feature;
- cross-platform smoke and accessibility expectations are updated before public
  exposure, not after;
- rollout can stop independently for that feature through the signed
  distribution manifest and the user negative control;
- the production loader remains unchanged unless a separate approved milestone
  explicitly integrates it.

A feature that cannot satisfy cases 17 and 19 must stay out of Daylight even if
its package lifecycle works in tests.

## What remains outside the first Daylight experiment

The following stay outside the first public Daylight experiment and must not be
implicitly claimed:

- production release-channel enablement;
- production trust-root deployment and production-grade dynamic key rotation or
  revocation;
- a general-purpose distribution service;
- automatic startup for arbitrary features;
- replacing the production feature loader;
- migration of existing features other than the already-scoped HUB app-menu
  surface;
- private-window migration, design case 17;
- general profile/data compatibility, design case 19;
- heap-leak freedom, full power-loss durability, same-user replacement-race
  resistance, multiprocess cache locking, and complete BFCache proof;
- full visual/accessibility certification.

If the first experiment expands beyond `hub-panel-menu`, design cases 17 and 19
become blocking again for each newly migrated feature.

## Approval gates before implementation

1. Approve or amend this rollout boundary and milestone order.
2. Approve the `starlight`/`main` catch-up and the required branch-control model.
3. Approve Daylight key custody and the acceptance of browser-update-based key
   removal as the initial revocation floor.
4. Approve the fixed distribution endpoint model and separate
   package/distribution-signing key custody.
5. Approve D5a Floorp workflow definition changes and the separate human
   repository, Cloudflare Pages, domain, deploy-credential, and approval
   environment settings needed for publication.
6. Separately approve D5b before any Floorp-Updates PR is opened, including its
   exact-path writer contract and human repository/deploy-permission changes.
7. Separately approve the first actual public Daylight publish after D6 passes.
