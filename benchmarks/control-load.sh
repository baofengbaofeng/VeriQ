#!/usr/bin/env bash
# P04/P05, Linux. Use one NEW veriq_bench_*_test MySQL schema per invocation.
# Provide VERIQ_DATABASE_URL, MYSQL_DEFAULTS (private client file for the same local MySQL),
# MYSQL_PID, DEVICES (20, 200, 1000, 5000), RESULTS (a new NDJSON file) and VERIQ_BENCH_ISOLATED=1.
# Requires cargo build --locked --workspace, Node and the installed compiler dependencies.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
: "${MYSQL_DEFAULTS:?}" "${MYSQL_PID:?}" "${RESULTS:?}" "${DEVICES:?}" "${VERIQ_DATABASE_URL:?}"
[[ ${VERIQ_BENCH_ISOLATED:-0} == 1 && ! -e "$RESULTS" ]]
[[ $DEVICES =~ ^(20|200|1000|5000)$ && $MYSQL_PID =~ ^[1-9][0-9]*$ && -r /proc/$MYSQL_PID/stat ]]
export VERIQ_NODE="$(command -v node)"
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
const env = process.env;
const url = new URL(env.VERIQ_DATABASE_URL);
assert.ok(url.protocol === "mysql:" && url.hostname === "127.0.0.1" && !url.search && !url.hash);
assert.match(url.pathname, /^\/veriq_bench_[a-z0-9_]+_test$/);
const count = execFileSync("mysql", ["--defaults-extra-file=" + env.MYSQL_DEFAULTS, "--protocol=TCP",
    "--host=127.0.0.1", "--port=" + (url.port || 3306), "--database=" + url.pathname.slice(1),
    "--batch", "--skip-column-names", "--execute",
    "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()"], {encoding: "utf8"});
assert.equal(count.trim(), "0", "Refusing a nonempty schema");
JS
bin="${CARGO_TARGET_DIR:-target}/${PROFILE:-debug}"
dir=$(mktemp -d)
export LOG_LEVEL=NOTICE VERIQ_STORE="$dir/store" API_LOG="$dir/api.log"
export VERIQ_ADMIN_PASSWORD="$(openssl rand -hex 24)" VERIQ_ASSET_KEY="$(openssl rand -hex 32)"
export VERIQ_A="http://127.0.0.1:${TEST_PORT_A:-13110}"
export VERIQ_ORIGIN="$VERIQ_A"
unset VERIQ_DELIVERY_TARGETS VERIQ_S3_BUCKET VERIQ_WEB
mkdir "$VERIQ_STORE"
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test
pids=()
stop_services() {
    for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
    wait || true
}
trap stop_services EXIT
trap 'exit 1' INT TERM
"$bin/veriq-server" --listen "${VERIQ_A#http://}" >"$API_LOG" 2>&1 &
export API_PID=$!
pids+=("$API_PID")
curl --retry 20 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_A/ready"
kill -0 "$API_PID"
for role in compiler scheduler worker; do
    "$bin/veriq-$role" >"$dir/$role.log" 2>&1 &
    pids+=("$!")
    export "${role^^}_PID=$!"
done
printf 'Private logs and FILE objects in %s\n' "$dir"
node benchmarks/control-load.mjs
for pid in "${pids[@]}"; do kill -0 "$pid"; done
