---
name: floorp-qa-run
description: Explicitly invoked optional helper for checking a trusted local Floorp build in a temporary profile, including basic browser operation when requested.
---

<!-- SPDX-License-Identifier: MPL-2.0 -->

# Run optional local Floorp QA

Use this Skill only when explicitly invoked by name. Do not invoke another
Skill or chain Skills. It provides optional local execution assistance and is
not a merge, release, or CI gate. A pre-existing QA plan is not required, but
the executable scope is only the user's explicit request.

1. Confirm the exact trusted local build, source revision, platform, requested
   scope, and evidence location. Do not install, download, build, or use an
   unverified binary. Stop on ambiguity or a missing fixture rather than
   inventing a result.
2. Launch only the trusted local build with a new temporary profile and an
   isolated temporary directory. Do not use real profiles, personal data,
   other applications, external network access, system setting changes, or
   clocks. Keep unrelated profiles and applications closed.
3. Within the explicit request, check basic operation: start the browser;
   create, switch, and close tabs; open local pages such as loopback or local
   test fixtures; navigate back and forward; then terminate the browser.
   Record exact inputs and visible results. Do not widen the scope or retry
   away the first failure.
4. Clean up or preserve only your own temporary artifacts as the user
   requested. Never touch pre-existing profiles or unrelated files.
5. Report observations, evidence, and not-performed items separately, with
   commands or file references where available. Do not send results
   externally, alter the request while executing it, or present the outcome as
   a precondition for merging or release.
