#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
app=$1
test -s "$app/modules/UpdateUtils.sys.mjs"
test ! -e "$app/omni.ja"
deno install --frozen --allow-scripts
buildid2="$(deno run -A tools/scripts/gen-uuid.ts)"
deno eval '
  import {assembleDaylightProduct} from "./tools/experimental-candidate.ts";
  const [app, build, uuid, sequence, staging] = Deno.args;
  const version = await assembleDaylightProduct(app, build, uuid, sequence, staging);
  await Deno.writeTextFile(app + "/daylight-version.json", JSON.stringify(version), {createNew:true});
  console.log(version);
' "$app" "$MOZ_BUILD_DATE" "$buildid2" "$SEQUENCE" "$RUNNER_TEMP/stage"
test -s "$app/noraneko-candidate/noraneko.manifest"
test ! -e "$app/distribution/policies.json"
