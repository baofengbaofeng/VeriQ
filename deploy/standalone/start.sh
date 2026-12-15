#!/usr/bin/env bash
# Start from a verified unpacked server release. First installation needs a maintenance URL.
set -euo pipefail
umask 077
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
}
trap shutdown EXIT
trap 'exit 0' INT TERM
for role in server scheduler worker compiler; do
    "$root/bin/veriq-$role" &
    pids+=("$!")
done
wait -n
exit 1
