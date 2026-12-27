#!/usr/bin/env bash
# Start from a verified unpacked server release. First installation needs a maintenance URL.
set -euo pipefail
umask 077
if [[ ${1:-} == --compose ]]; then
    root=$(cd "$(dirname "$0")/../.." && pwd -P)
    node="$root/engines/node/bin/node"
    if [[ ! -x $node ]]; then node=node; fi
    exec "$node" "$root/deploy/centos/images.mjs" compose standalone
fi
[[ $# == 0 || ( $# == 1 && $1 == --init ) ]]
dir=${VERIQ_CONTROL_DIR:-}
if [[ -n $dir ]]; then
    [[ $dir == /* && -d $dir && ! -L $dir && $(stat -c '%u:%a' "$dir") == "$EUID:700" ]]
    exec 9<"$dir"
    flock -n 9 || exit 1
fi
: "${VERIQ_DATABASE_URL:?set runtime connection}" "${VERIQ_STORE:?set private artifact directory}"
entry=${VERIQ_ROOT:-/opt/veriq/current}
root=$(realpath -e "$entry")
if [[ $root == */releases/server-* ]]; then
    # Hold a shared lock for the entire role group and check the link again
    # after acquiring it. A concurrent switch must not launch a retired build.
    installation=$(dirname "$(dirname "$root")")
    exec 8<"$installation"
    flock -sn 8
    [[ $root == "$(realpath -e "$installation/current")" ]]
fi
export VERIQ_WEB="$root/web"
if [[ ${1:-} == --init ]]; then
    : "${VERIQ_MAINTENANCE_URL:?set maintenance connection}" "${VERIQ_ADMIN_EMAIL:?}" "${VERIQ_ADMIN_PASSWORD:?}"
    VERIQ_DATABASE_URL=$VERIQ_MAINTENANCE_URL "$root/bin/veriq-admin" migrate
    "$root/bin/veriq-admin" init --email "$VERIQ_ADMIN_EMAIL"
fi
unset VERIQ_ADMIN_PASSWORD VERIQ_MAINTENANCE_URL
"$root/bin/veriq-admin" doctor
pids=()
shutdown() {
    for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
    wait || true
    if [[ -n $dir && -p $dir/stop && ! -L $dir/stop ]]; then unlink "$dir/stop"; fi
}
trap shutdown EXIT
trap 'exit 0' INT TERM
if [[ -n $dir ]]; then
    if [[ -p $dir/stop && ! -L $dir/stop && -O $dir/stop ]]; then unlink "$dir/stop"; fi
    mkfifo -m 600 "$dir/stop"
    (
        exec 7<>"$dir/stop"
        while IFS= read -r request <&7; do
            if [[ $request == stop ]]; then exit 0; fi
        done
        exit 1
    ) &
    watcher=$!
    pids+=("$watcher")
fi
for role in server scheduler worker compiler; do
    if [[ $role == server && -n ${VERIQ_ORACLE_CLIENT:-} ]]; then
        [[ $VERIQ_ORACLE_CLIENT == /* && $VERIQ_ORACLE_CLIENT != *:* && -f $VERIQ_ORACLE_CLIENT/libclntsh.so ]]
        LD_LIBRARY_PATH="$VERIQ_ORACLE_CLIENT${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$root/bin/veriq-server" &
    else
        "$root/bin/veriq-$role" &
    fi
    pids+=("$!")
done
if wait -n -p completed && [[ -n $dir && ${completed:-} == "$watcher" ]]; then exit 0; fi
exit 1
