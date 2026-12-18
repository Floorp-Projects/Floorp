#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# GitHub-hosted ephemeral guest only. Gecko starts its own sandbox for each
# content process. Keep network policy outside the browser process tree.
set -euo pipefail
[[ "$(uname -s)" == Darwin && "$RUNNER_ENVIRONMENT" == github-hosted &&
   "$GITHUB_ACTIONS" == true && "$GITHUB_REPOSITORY" == Floorp-Projects/Floorp ]]
[[ -z "${GH_TOKEN:-}" && -z "${WINDSURF_API_KEY:-}" ]]
# Use the guest's active login session for the WindowServer. A separate
# effective group scopes the packet filter to this process tree without
# changing the Actions agent's network access or Gecko's native sandbox.
python_bin=$(command -v python)
account=$(id -un)
group=floorpqaci
gid=49123
if /usr/bin/dscl . -read "/Groups/$group" >/dev/null 2>&1 ||
   [[ -n "$(/usr/bin/dscl . -search /Groups PrimaryGroupID "$gid")" ]]; then exit 70; fi
sudo -n /usr/bin/dscl . -create "/Groups/$group"
sudo -n /usr/bin/dscl . -create "/Groups/$group" PrimaryGroupID "$gid"
[[ "$(sudo -n -u "$account" -g "$group" /usr/bin/id -g)" == "$gid" ]]
# Use only a dedicated anchor under the guest's existing wildcard. Never
# replace the host ruleset, flush states, or give the browser a sudo context.
pf=(sudo -n /sbin/pfctl)
"${pf[@]}" -sr | grep -F 'anchor "com.apple/*"' >/dev/null
anchor=com.apple/floorpqa
printf 'block drop out quick on ! lo0 proto { tcp udp } from any to any group %s\n' "$gid" |
  "${pf[@]}" -a "$anchor" -f -
"${pf[@]}" -E
"${pf[@]}" -s info | grep -F 'Status: Enabled' >/dev/null
rules=$("${pf[@]}" -a "$anchor" -sr)
printf '%s\n' "$rules"
for proto in tcp udp; do
  printf '%s\n' "$rules" | grep -E "^block .*out quick .*proto $proto .*group (=? *)?($gid|$group)( |$)" >/dev/null
done
exec sudo -n -u "$account" -g "$group" /usr/bin/env -i HOME="$HOME" TMPDIR="$TMPDIR" \
  USER="$account" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 \
  RUNNER_ENVIRONMENT=github-hosted GITHUB_ACTIONS=true QA_OFFLINE=Darwin \
  GITHUB_RUN_ID="$GITHUB_RUN_ID" GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" \
  QA_KIND="$QA_KIND" QA_TARGET="$QA_TARGET" QA_PLAN_SHA="$QA_PLAN_SHA" \
  "$python_bin" -B tools/agentic_qa/product.py run
