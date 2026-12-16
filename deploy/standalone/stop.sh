#!/usr/bin/env bash
# No PID files. Signal only the cooperating foreground group; wait for its lock.
set -euo pipefail
case "${1:-}" in
    --compose) exec docker compose -f "$(dirname "$0")/compose.yaml" stop ;;
    --systemd) exec systemctl stop veriq-{scheduler,compiler,worker,server}.service ;;
    "") ;;
    *) exit 2 ;;
esac
dir=${VERIQ_CONTROL_DIR:?set the same private control directory as start.sh}
[[ $dir == /* && -d $dir && ! -L $dir && $(stat -c '%u:%a' "$dir") == "$EUID:700" ]]
exec 9<"$dir"
if flock -n 9; then exit 0; fi
[[ -p $dir/stop && ! -L $dir/stop && -O $dir/stop ]]
timeout 5 bash -c 'printf "stop\n" > "$1"' stop "$dir/stop"
flock -w 60 9
