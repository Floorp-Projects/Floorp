#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -eu
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$GITHUB_ACTIONS" == true ]]
# Keep the runner outside the network namespace. Drop privileges before Python.
exec sudo unshare --net bash -ec '
  ip link set lo up
  exec sudo -u "$1" env DISPLAY="$2" XAUTHORITY="$3" RUNNER_ENVIRONMENT=github-hosted \
    GITHUB_ACTIONS=true QA_OFFLINE=Linux GITHUB_RUN_ID="$4" GITHUB_RUN_ATTEMPT="$5" \
    QA_KIND="$6" QA_TARGET="$7" QA_PLAN_SHA="$8" LD_LIBRARY_PATH="${10}" "$9" -B tools/agentic_qa/product.py run
' bash "$USER" "$DISPLAY" "$XAUTHORITY" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" \
  "$QA_KIND" "$QA_TARGET" "$QA_PLAN_SHA" "$(command -v python)" "${LD_LIBRARY_PATH:-}"
