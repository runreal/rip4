#!/bin/sh
# Entry point of the runner and e2e images. Runs the same gates as
# .github/workflows/ci.yml, inside the container.
#
#   suite    typecheck, lint, format, build + Node import, full test run (default)
#   test     vp run test only
#   remote   only the checks against the seeded lab p4d (RIP4_REMOTE_P4PORT)
#   e2e      web UI Chromium scripts (e2e image)
#   package  release artefact for this platform, its smoke test, and the suite on it
#
# With RIP4_REMOTE_P4PORT set (compose does), the lab p4d is seeded first (a no-op
# when already seeded) and packages/p4-native/test/remote-server.test.ts runs
# against it; every other test still starts its own disposable pinned p4d.
set -eu
mode=${1:-suite}
[ $# -gt 0 ] && shift
timeout=${RIP4_TEST_TIMEOUT:-30000}

step() { printf '\n==> %s\n' "$*"; }

seed_remote() {
  [ -n "${RIP4_REMOTE_P4PORT:-}" ] || return 0
  step "seed lab p4d at $RIP4_REMOTE_P4PORT"
  vpx packages/testkit/src/cli.ts seed
}

case "$mode" in
  suite)
    step "verify pinned toolchain"; vp run lab:verify
    step typecheck; vp run typecheck
    step lint; vp run lint
    step format; vp run format:check
    step build; vp run build
    node --input-type=module -e 'await import("./packages/p4/dist/index.js"); await import("./packages/review/dist/index.js"); await import("./packages/core/dist/index.js");'
    seed_remote
    step test; vp test run --testTimeout "$timeout" "$@"
    ;;
  test)
    seed_remote
    vp test run --testTimeout "$timeout" "$@"
    ;;
  remote)
    : "${RIP4_REMOTE_P4PORT:?remote needs RIP4_REMOTE_P4PORT}"
    seed_remote
    vp test run --testTimeout "$timeout" packages/p4-native/test/remote-server.test.ts "$@"
    ;;
  e2e)
    vp run web:e2e "$@"
    ;;
  package)
    vp run package:local
    archive=$(find .lab/packages -maxdepth 1 -type f -name '*.tar.gz' -print -quit)
    test -n "$archive"
    vp run package:smoke "$archive"
    seed_remote
    RIP4_TEST_HOST="$PWD/${archive%.tar.gz}/rip4" vp test run --testTimeout "$timeout" "$@"
    ;;
  *)
    exec "$mode" "$@"
    ;;
esac
