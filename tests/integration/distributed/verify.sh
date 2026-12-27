#!/usr/bin/env bash
# Only run on a fresh, disposable MySQL 8.4 test database.
set -euo pipefail
umask 077
[[ ${VERIQ_DATABASE_URL##*/} =~ ^veriq_[a-z0-9_]*test$ ]] || \
    { echo 'Dedicated veriq_*test database required' >&2; exit 2; }
bin="${CARGO_TARGET_DIR:-target}/debug"
export VERIQ_NODE=$(command -v node)
export VERIQ_A=http://127.0.0.1:${TEST_PORT_A:-13000} VERIQ_B=http://127.0.0.1:${TEST_PORT_B:-13001} \
    VERIQ_ORIGIN=http://127.0.0.1:${TEST_PORT_A:-13000}
export VERIQ_STORE=${VERIQ_STORE:-$(mktemp -d)}
: "${VERIQ_ADMIN_PASSWORD:?}"
"$bin/veriq-admin" migrate
"$bin/veriq-admin" migrate
setup=$("$bin/veriq-admin" init --email admin@example.test)
workspace=$(node -p 'JSON.parse(process.argv[1]).workspaceId' "$setup")
account=$(node -p 'JSON.parse(process.argv[1]).accountId' "$setup")
node tests/integration/assets/https.mjs "$bin/veriq-server"
node tests/integration/server/oauth.mjs "$account" "$bin/veriq-server" "$workspace"
evidence_dir=$(mktemp -d)
VERIQ_EVIDENCE_SOURCES=$(node tests/integration/assets/evidence.mjs "$evidence_dir" "$workspace")
export VERIQ_EVIDENCE_SOURCES
"$bin/veriq-admin" doctor
pids=()
export VERIQ_REPORT_PROBE="$(mktemp)"
stop_services() {
    for pid in ${pids[@]+"${pids[@]}"}; do kill -TERM "$pid" 2>/dev/null || true; done
    wait || true
    unlink "$VERIQ_REPORT_PROBE"
    rm -rf -- "$evidence_dir"
}
trap stop_services EXIT
trap 'exit 1' INT TERM
node tests/integration/distributed/shutdown.mjs
node tests/integration/runtime/offline.mjs
for url in "$VERIQ_A" "$VERIQ_B"; do
    "$bin/veriq-server" --listen "${url#http://}" &
    pids+=("$!")
    curl --retry 10 --retry-delay 1 --retry-connrefused -fsS "$url/ready"
done
for role in scheduler worker compiler; do
    "$bin/veriq-$role" &
    pids+=("$!")
done
node tests/integration/assets/http.mjs
node tests/integration/server/session.mjs
node tests/integration/server/account.mjs
node tests/integration/server/client-audit.mjs
node tests/integration/server/audit-read.mjs
node tests/integration/server/notifications.mjs
node tests/integration/server/employees.mjs
node tests/integration/server/recovery-mail.mjs "$bin/veriq-worker"
node tests/integration/server/workspaces.mjs
node tests/integration/server/members.mjs
node tests/integration/server/role-policy.mjs
node tests/integration/server/service-accounts.mjs
node tests/integration/server/rotation.mjs
node tests/integration/server/documents.mjs
node tests/integration/server/resources.mjs
node tests/integration/server/manual.mjs
node tests/integration/server/mcp.mjs
node tests/integration/assets/http-preview.mjs "$bin/veriq-server"
node tests/integration/server/dataset-copies.mjs
node tests/integration/server/tables.mjs
if [[ -n ${VERIQ_TEST_RETENTION_DEFAULTS:-} ]]; then
    MYSQL_DEFAULTS="$VERIQ_TEST_RETENTION_DEFAULTS" \
        node tests/integration/assets/database-evidence.mjs "$bin/veriq-server"
    MYSQL_DEFAULTS="$VERIQ_TEST_RETENTION_DEFAULTS" bash tests/integration/distributed/editor-plan.sh
    MYSQL_DEFAULTS="$VERIQ_TEST_RETENTION_DEFAULTS" bash tests/integration/distributed/editor-expiry.sh
fi
node tests/integration/server/invitations.mjs
node tests/integration/server/reviews.mjs
node tests/integration/server/cli-retry.mjs
if [[ ${VERIQ_TEST_WORKSPACE_UI:-} == 1 ]]; then
    node tests/e2e/browser/journeys/rust-workspaces.mjs
    node tests/e2e/browser/journeys/rust-device-authorization.mjs
    node tests/e2e/browser/journeys/rust-requirements.mjs
    node tests/e2e/browser/journeys/rust-resources.mjs
    node tests/e2e/browser/journeys/rust-environment.mjs
fi
node tests/integration/server/model-stream.mjs
node tests/integration/server/providers.mjs "$workspace"
node tests/contracts/logging/live.mjs
node tests/integration/runtime/full-stack.mjs
if [[ -n ${VERIQ_TEST_RETENTION_DEFAULTS:-} ]]; then
    MYSQL_DEFAULTS="$VERIQ_TEST_RETENTION_DEFAULTS" bash tests/integration/distributed/retention.sh
fi
node tests/integration/server/stream.mjs
node tests/integration/server/isolation.mjs
node tests/integration/server/control.mjs
node tests/integration/server/repair.mjs
for pid in "${pids[@]}"; do kill -0 "$pid"; done

# F16. Hard-stop only this harness's first child after an acknowledged upload.
# The surviving API has to reauthenticate and retrieve the original immutable bytes.
kill -KILL "${pids[0]}"
wait "${pids[0]}" || [[ $? == 137 ]]
pids=("${pids[@]:1}")
node tests/integration/distributed/failover.mjs
node tests/integration/distributed/outage.mjs
