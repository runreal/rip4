#!/usr/bin/env bash
# Runs the rip4 test suite in Docker against the pinned official p4d: builds the
# images, starts a throwaway seeded lab p4d, runs the runner, and tears it all down.
#
#   scripts/docker/test.sh [suite|test|remote|package|e2e|bash] [extra args]
#
#   suite    (default) typecheck, lint, format, build, full test run, remote checks
#   test     tests only;  remote: only the seeded-lab checks
#   package  release artefact + smoke;  e2e: web UI Chromium scripts
#
# Environment: RIP4_LAB_KEEP=1 keeps the containers and volumes afterwards;
# RIP4_TEST_PROJECT names the compose project (default rip4-test-<pid>), so several
# runs and a local lab (scripts/docker/lab.sh) can coexist.
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
compose=(docker compose -f "$here/docker/compose.yaml" -p "${RIP4_TEST_PROJECT:-rip4-test-$$}")
mode=${1:-suite}
[ $# -gt 0 ] && shift
service=runner
[ "$mode" = e2e ] && service=e2e

# A free host port, so a running local lab on 1666 is not disturbed.
export RIP4_LAB_PORT=""

cleanup() {
  status=$?
  if [ "${RIP4_LAB_KEEP:-0}" != 1 ]; then
    "${compose[@]}" --profile tools down --volumes --remove-orphans >/dev/null 2>&1 || true
  else
    echo "kept: ${compose[*]} ..." >&2
  fi
  exit $status
}
trap cleanup EXIT INT TERM

"${compose[@]}" --profile tools build p4d "$service"
"${compose[@]}" up -d --wait p4d
tty=()
[ -t 0 ] && [ -t 1 ] || tty=(-T)
"${compose[@]}" run --rm "${tty[@]}" "$service" docker/run-tests.sh "$mode" "$@"
