# Starlight Beta preview

This is an isolated, disposable Linux x86_64 build. The only persistent
output is a diagnostic JSON summary in the Actions log. The summary is
unsigned and cannot authorize a release or an update. The update policy
in the staged application disables automatic updates.

- On protected main, an authorized maintainer may dispatch
  `starlight-candidate.yml` with `check` (default) or `linux`. The first
  option does not build Gecko. Use a fresh dispatch to recover a failed run.
- Only a push changing `.github/daylight/beta.json` on protected main
  can trigger automatic builds, and only when the repository variable
  `STARLIGHT_CANDIDATE_ENABLED` is exactly `true`. Leave it unset during
  review. Turning it off stops future push builds and does not affect Daylight.
- The Beta proposal remains a separate, reviewed change. The job checks
  out the immutable Runtime revision, composes the same reviewed Beta tree
  as Daylight, checks the compiled channel and profile, then runs the private
  Floorp probes. The run number is only a preview sequence, never a release
  counter. Run numbers above 65535 are rejected.
- Do not reuse Daylight update trust, signing receipts, version counters or
  endpoints. The existing manual validation path for externally produced
  Runtime archives still requires its original provenance checks. This job
  accepts no external archives and has no upload, signing or publishing step.

Run the host checks from the repository root using Python 3.11+, Deno 2
and GNU tar on Linux.

```sh
python3 -B -m unittest discover -s .github/daylight
python3 -B -m unittest discover -s .github/starlight
bash -n .github/starlight/build.sh
deno check --frozen --node-modules-dir=none tools/experimental-candidate.ts
deno test --frozen --node-modules-dir=none --allow-read --allow-write --allow-run=tar tools/src/experimental_candidate.test.ts .github/starlight/test_candidate.ts
```
