#!/usr/bin/env bash
# Instrumented Runtime build at the locked release source commit. Keep the
# compile OBJDIR so the stock harness, manifests and fixtures come from it.
set -euo pipefail
RUNTIME="${1:?Runtime checkout at the locked commit}"
LOCK="${2:?floorp-runtime.lock.json}"
BUILD_DATE="${3:?MOZ_BUILD_DATE}"
FLOORP="$(cd "$(dirname "$LOCK")" && pwd)"
commit=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["source"]["commit"])' "$LOCK")
tree=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["source"]["tree"])' "$LOCK")
cd "$RUNTIME"
[[ "$(git rev-parse HEAD)" == "$commit" && "$(git rev-parse 'HEAD^{tree}')" == "$tree" ]] || {
  echo "Runtime checkout does not match $LOCK" >&2; exit 1; }
git diff --quiet HEAD -- || { echo "Runtime checkout is not clean" >&2; exit 1; }
for patch in .github/patches/upstream/*.patch; do
  git apply --ignore-space-change --ignore-whitespace "$patch"
done
# Keep C++ and Rust refcount logging in sync and finish instrumented teardown.
refcount_patch="$FLOORP/tools/qa/native-bridge/runtime-refcount-logging.patch"
git apply --check "$refcount_patch"
git apply "$refcount_patch"
GITHUB_WORKSPACE="$PWD" bash .github/workflows/scripts/setup-floorp.sh linux x86_64 false false "" "" "$BUILD_DATE"
if [[ -z "${ACTIONS_RESULTS_URL:-}" ]]; then
  sed -i "/^mk_add_options 'export SCCACHE_GHA_ENABLED=on'$/d" mozconfig
fi
grep -Eq '^[[:space:]]*ac_add_options[[:space:]]+--disable-tests' mozconfig && {
  echo "tests are disabled in the release mozconfig" >&2; exit 1; }
# browser_async_flushes.js is upstream run-if=crashreporter. Keep the reporter
# built for the shadow product; Floorp preferences keep reports local.
sed -Ei 's/^[[:space:]]*ac_add_options[[:space:]]+--disable-crashreporter([[:space:]].*)?$/ac_add_options --enable-crashreporter/' mozconfig
if ! grep -Eq '^[[:space:]]*ac_add_options[[:space:]]+--enable-crashreporter([[:space:]]|$)' mozconfig; then
  echo 'ac_add_options --enable-crashreporter' >> mozconfig
fi
if ! grep -Eq '^[[:space:]]*ac_add_options[[:space:]]+--enable-logrefcnt' mozconfig; then
  echo 'ac_add_options --enable-logrefcnt' >> mozconfig
fi
export MOZ_BUILD_DATE="$BUILD_DATE" LIBGL_ALWAYS_SOFTWARE=1
export MOZ_NUM_JOBS=$(( $(nproc) * 3 / 4 ))
sudo apt-get update -y
sudo apt-get install -y xvfb mesa-utils
xvfb-run -a -s "-screen 0 1024x768x24" ./mach configure
xvfb-run -a -s "-screen 0 1024x768x24" nice -n 10 ./mach build --jobs="$MOZ_NUM_JOBS"
xvfb-run -a -s "-screen 0 1024x768x24" ./mach package
# Stock package-tests also stages jsreftest and cppunittest suites this
# Runtime does not build; stage and archive only what the cohort consumes.
# One make run, as package-tests does: each separate run repeats
# install-test-files and make-stage-dir, and the repeat fails on symlinked
# support-file directories and wipes the earlier stage.
make -C obj-x86_64-pc-linux-gnu -j1 -s stage-config stage-mach stage-extensions stage-mochitest
name=$(basename obj-x86_64-pc-linux-gnu/dist/floorp-*.linux-x86_64.tar.xz .tar.xz)
for kind in common mochitest condprof; do
  ./mach python -m mozbuild.action.test_archive "$kind" \
    "$PWD/obj-x86_64-pc-linux-gnu/dist/$name.$kind.tests.tar.zst"
done
deleted=$(git ls-files --deleted)
[[ -z "$deleted" ]] || { echo "staging removed tracked source files: $deleted" >&2; exit 1; }
