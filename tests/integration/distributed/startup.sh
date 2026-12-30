#!/usr/bin/env bash
# Use a dedicated bootstrap database so initialization cannot seed a later integration test.
set -euo pipefail
umask 077
: "${VERIQ_DATABASE_URL:?}" "${VERIQ_STORE:?}" "${VERIQ_ADMIN_PASSWORD:?}"
[[ $VERIQ_DATABASE_URL =~ ^mysql://[^/]+@127\.0\.0\.1:[0-9]+/veriq_boot_test$ ]] || exit 2
bin="${CARGO_TARGET_DIR:-target}/debug"
export VERIQ_ORIGIN=http://127.0.0.1:13421
"$bin/veriq-admin" migrate
"$bin/veriq-admin" migrate
"$bin/veriq-admin" doctor
"$bin/veriq-admin" init --email admin@example.test >/dev/null
unset VERIQ_ADMIN_PASSWORD
pids=()
stop_roles() {
    for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
    wait || true
}
trap stop_roles EXIT
trap 'exit 1' INT TERM
"$bin/veriq-server" --listen "${VERIQ_ORIGIN#http://}" &
pids+=("$!")
for role in scheduler worker compiler; do
    "$bin/veriq-$role" &
    pids+=("$!")
done
# Readiness checks the API's store and database. Also detect a background role exiting at startup.
curl --retry 12 --retry-delay 1 --retry-connrefused -fsS "$VERIQ_ORIGIN/ready" >/dev/null
for pid in "${pids[@]}"; do kill -0 "$pid"; done
echo 'PASS migrate twice, doctor, init, API readiness and control role startup'
