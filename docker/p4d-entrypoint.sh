#!/bin/sh
# Runs the pinned official p4d for the Docker lab. The server profile matches
# LabServer's reference profile (packages/testkit/src/server.ts, REFERENCE_CONFIG):
# 2026.1 defaults to security=4 with no auto-created users, so a lab server lowers
# them. This is a test fixture, never a production server.
#
#   P4D_PORT            listen address inside the container (default 1666)
#   P4D_CASE            0 = case-sensitive (default), 1 = case-insensitive (fixed per root)
#   P4D_UNICODE         1 = unicode server (p4d -xi on first start only)
set -eu
root=${P4ROOT:-/p4/root}
port=${P4D_PORT:-1666}
case_flag="-C${P4D_CASE:-0}"
mkdir -p "$root"
if [ "${P4D_UNICODE:-0}" = 1 ] && [ ! -e "$root/db.counters" ]; then
  p4d -r "$root" "$case_flag" -xi
fi
exec p4d -r "$root" -p "$port" -L "$root/log" "$case_flag" \
  -v security=0 \
  -v dm.user.noautocreate=0 \
  -v dm.user.setinitialpasswd=1 \
  -v run.users.authorize=0 \
  -v dm.user.autoprotections=0 \
  "$@"
