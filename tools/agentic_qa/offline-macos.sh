#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# GitHub-hosted ephemeral guest only. Gecko starts its own sandbox for each
# content process. Keep network policy outside the browser process tree.
set -euo pipefail
[[ "$(uname -s)" == Darwin && "$RUNNER_ENVIRONMENT" == github-hosted &&
   "$GITHUB_ACTIONS" == true && "$GITHUB_REPOSITORY" == Floorp-Projects/Floorp ]]
[[ -z "${GH_TOKEN:-}" && -z "${WINDSURF_API_KEY:-}" ]]
python_bin=$(python -c 'import os, sys; print(os.path.realpath(sys.executable))')
guest=$(mktemp -d /private/tmp/floorpqa.XXXXXXXX)
account=floorpqaci
uid=49123
if id "$account" >/dev/null 2>&1 || id "$uid" >/dev/null 2>&1; then exit 70; fi
# This account has no password, login shell, admin membership or runner files.
# The disposable VM and its launcher directories are discarded after this job.
sudo -n /usr/bin/dscl . -create "/Users/$account"
sudo -n /usr/bin/dscl . -create "/Users/$account" UniqueID "$uid"
sudo -n /usr/bin/dscl . -create "/Users/$account" PrimaryGroupID 20
sudo -n /usr/bin/dscl . -create "/Users/$account" UserShell /usr/bin/false
sudo -n /usr/bin/dscl . -create "/Users/$account" NFSHomeDirectory "$guest/home"
[[ "$(id -u "$account")" == "$uid" ]]
mkdir -p "$guest/home/Applications" "$guest/tmp" "$guest/tools/app-shim" \
  "$guest/tools/workspace-restart-development" "$guest/_dist"
cp -R tools/agentic_qa "$guest/tools/"
cp tools/app-shim/test-runtime.py "$guest/tools/app-shim/"
cp tools/workspace-restart-development/session.py "$guest/tools/workspace-restart-development/"
cp -R _dist/agentic-qa "$guest/_dist/"
links=$(find "$guest" -type l -print)
[[ -z "$links" ]]
sudo -n chown -R "$account" "$guest"
sudo -n chmod 755 "$guest"
# Use only a dedicated anchor under the guest's existing wildcard. Never
# replace the host ruleset, flush states, or give the browser a sudo context.
pf=(sudo -n /sbin/pfctl)
"${pf[@]}" -sr | grep -F 'anchor "com.apple/*"' >/dev/null
anchor=com.apple/floorpqa
printf 'block drop out quick on ! lo0 proto { tcp udp } from any to any user %s\n' "$uid" |
  "${pf[@]}" -a "$anchor" -f -
"${pf[@]}" -E
"${pf[@]}" -s info | grep -F 'Status: Enabled' >/dev/null
rules=$("${pf[@]}" -a "$anchor" -sr)
printf '%s\n' "$rules"
for proto in tcp udp; do
  printf '%s\n' "$rules" | grep -E "^block .*out quick .*proto $proto .*user (=? *)?($uid|$account)( |$)" >/dev/null
done
code=0
(
  cd "$guest"
  exec sudo -n -u "$account" /usr/bin/env -i HOME="$guest/home" TMPDIR="$guest/tmp" \
    USER="$account" PATH=/usr/bin:/bin:/usr/sbin:/sbin MOZ_HEADLESS=1 \
    RUNNER_ENVIRONMENT=github-hosted GITHUB_ACTIONS=true QA_OFFLINE=Darwin \
    GITHUB_RUN_ID="$GITHUB_RUN_ID" GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" \
    QA_KIND="$QA_KIND" QA_TARGET="$QA_TARGET" QA_PLAN_SHA="$QA_PLAN_SHA" \
    "$python_bin" -B tools/agentic_qa/product.py run
) || code=$?
# Only regular observation files leave the guest account, including failures.
python -B - "$guest/_dist/agentic-qa/evidence" <<'PY'
import os, re, stat, sys
from pathlib import Path
src = Path(sys.argv[1])
dest = Path("_dist/agentic-qa/evidence")
dest.mkdir()
size = 0
for n, p in enumerate(src.iterdir()):
    if n >= 256 or not re.fullmatch(r"[a-zA-Z0-9_-]{1,96}[.](json|png)", p.name):
        raise ValueError("Unexpected evidence entry")
    with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        size += info.st_size
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 49123 or size > 96 * 1024**2:
            raise ValueError("Invalid guest evidence")
        with (dest / p.name).open("xb") as out:
            remaining = info.st_size
            while remaining:
                chunk = stream.read(min(remaining, 1024**2))
                if not chunk:
                    raise ValueError("Truncated guest evidence")
                out.write(chunk)
                remaining -= len(chunk)
            if stream.read(1):
                raise ValueError("Guest evidence grew")
PY
exit "$code"
