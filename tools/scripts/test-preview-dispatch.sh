#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Run on Linux with the same Bash and jq used by the package job.
set -euo pipefail
cd "$(dirname "$0")/../.."
guard=$(sed -n '/name: Validate unsigned candidate dispatch/,/name: Acquire exact Runtime archive/{ /run: |/,/name: Acquire exact Runtime archive/{ /^          /s/^          //p; }; }' .github/workflows/package.yml | tr -d '\r')
[[ -n "$guard" ]]
export APPROVED_FLOORP_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export APPROVED_PIN='{"schema":"experimental-v2-validation","target":"Linux/x86_64","flavor":"starlight","floorpSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
export GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REPOSITORY=Floorp-Projects/Floorp-Runtime
export PLATFORM=Linux-x64 SKIP_SIGNING=true SIGNED_VALIDATION=false BETA=false
tmp=$(mktemp -d)
trap 'rm -f "$tmp/positive/private-preview-input/pin.json" "$tmp/negative/private-preview-input/pin.json"; rmdir "$tmp"/*/private-preview-input "$tmp"/* "$tmp" 2>/dev/null || true' EXIT
mkdir "$tmp/positive" "$tmp/negative"
RUNNER_TEMP="$tmp/positive" MODE=experimental-v2-validation bash -c "$guard"
[[ -s "$tmp/positive/private-preview-input/pin.json" ]]
if RUNNER_TEMP="$tmp/negative" MODE=legacy bash -c "$guard"; then
  echo 'Legacy mode accepted a preview pin' >&2
  exit 1
fi
