#!/usr/bin/env bash
# A long-lived, seeded, pinned official p4d in Docker for local development:
# point the TUI, rip4 --web or stock p4 at it. Data persists across `down`/`up`.
#
#   scripts/docker/lab.sh up        build, start on 127.0.0.1:${RIP4_LAB_PORT:-1666}, seed once
#   scripts/docker/lab.sh env       print shell exports (eval "$(scripts/docker/lab.sh env)")
#   scripts/docker/lab.sh p4 ARGS   run the pinned p4 inside the lab container
#   scripts/docker/lab.sh logs      follow p4d's container output
#   scripts/docker/lab.sh down      stop (keeps the depot)
#   scripts/docker/lab.sh reset     stop and delete the depot and seeded workspaces
#
# Seeded workspaces (dev-main, dev-feature, alice-main) live in .lab/docker/ws on
# this machine, at the same path the seed recorded as each client's Root.
# RIP4_LAB_CASE=1 / RIP4_LAB_UNICODE=1 choose the server mode on a fresh depot.
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
compose=(docker compose -f "$here/docker/compose.yaml" -p "${RIP4_LAB_PROJECT:-rip4-lab}")
export RIP4_LAB_PORT=${RIP4_LAB_PORT:-1666}
export RIP4_LAB_DIR="$here/.lab/docker"
export RIP4_LAB_UID=$(id -u) RIP4_LAB_GID=$(id -g)

print_env() {
  local state="$RIP4_LAB_DIR/client"
  mkdir -p "$state"
  # Isolated from your own P4CONFIG, P4ENVIRO, tickets and trust.
  cat <<EOS
export P4PORT='127.0.0.1:$RIP4_LAB_PORT'
export P4USER='dev'
export P4CLIENT='dev-main'
export P4CONFIG='.p4config.rip4-lab'
export P4ENVIRO='$state/p4enviro'
export P4TICKETS='$state/p4tickets'
export P4TRUST='$state/p4trust'
EOS
}

case "${1:-up}" in
  up)
    mkdir -p "$RIP4_LAB_DIR"
    "${compose[@]}" --profile tools build p4d seed
    "${compose[@]}" up -d --wait p4d
    "${compose[@]}" run --rm -T seed
    echo
    echo "Lab p4d on 127.0.0.1:$RIP4_LAB_PORT. Workspaces under $RIP4_LAB_DIR/ws."
    echo "Shell environment (or: eval \"\$(scripts/docker/lab.sh env)\"):"
    echo
    print_env
    ;;
  env) print_env ;;
  p4)
    shift
    "${compose[@]}" exec -T p4d p4 -p 127.0.0.1:1666 -u "${P4USER_LAB:-dev}" "$@"
    ;;
  logs) "${compose[@]}" logs -f p4d ;;
  down) "${compose[@]}" --profile tools down ;;
  reset)
    "${compose[@]}" --profile tools down --volumes --remove-orphans
    rm -rf "$RIP4_LAB_DIR"
    ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac
