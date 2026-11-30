#!/usr/bin/env bash
# Stop the stack THIS run started (by its pid file, never by name) and remove
# <run-dir>/instance. <run-dir>/evidence is always kept.
# Usage: cleanup.sh <run-dir> [--stop-only]   (--stop-only keeps instance DBs for a restart test)
set -uo pipefail
# The stack may have been started with any path form of the run dir; is_our_stack compares
# physical paths, so /tmp vs /private/tmp or a symlinked dir still match.
. "$(dirname "$0")/_ours.sh"
run=$(cd "$1" && pwd -P); pidf="$run/instance/stack.pid"; keep=0
if [ -f "$pidf" ]; then
  pid=$(cat "$pidf")
  if is_our_stack "$pid" "$run"; then
    kill -TERM "$pid"
    for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    kill -0 "$pid" 2>/dev/null && { echo "pid $pid ignored SIGTERM; sending SIGKILL"; kill -KILL "$pid"; }
    echo "stopped $pid"
  elif kill -0 "$pid" 2>/dev/null; then keep=1; echo "pid $pid is running but is not stack.mjs for $run; nothing killed, pid file and instance kept"
  else echo "pid $pid not running (stale pid file); nothing killed"; rm -f "$pidf"; fi
fi
if [ "${2:-}" != --stop-only ] && [ "$keep" = 0 ]; then rm -rf "$run/instance"; echo "removed $run/instance"; fi
echo "evidence kept: $run/evidence"; ls "$run/evidence" 2>/dev/null | sed 's/^/  /'
