#!/usr/bin/env bash
# Run only on the private schema created by the two-node integration harness.
set -euo pipefail
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ && -f ${MYSQL_DEFAULTS:?} ]]
db() {
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --host=127.0.0.1 --port="$port" --protocol=TCP --database="$schema" -N -B -e "$1"
}
# The editor fixture has exactly one manually triggered plan and the
# authentication adapter it used has since been revoked.
plan=$(db "SELECT DISTINCT p.public_id FROM execution_plans p
    JOIN plan_runs pr ON p.id=pr.plan_id JOIN jobs j ON j.run_id=pr.run_id
    JOIN execution_bindings b ON b.job_id=j.id JOIN asset_versions a ON a.id=b.adapter_version
    WHERE a.deleted=1 AND p.enabled=1 AND p.next_at IS NOT NULL")
[[ $plan =~ ^[a-f0-9-]{36}$ ]]
runs=$(db 'SELECT COUNT(*) FROM runs')
db "UPDATE execution_plans SET next_at=UTC_TIMESTAMP(6)-INTERVAL 10 SECOND WHERE public_id='$plan'"
for _ in {1..60}; do
    [[ $(db "SELECT enabled FROM execution_plans WHERE public_id='$plan'") = 0 ]] && break
    sleep 1
done
[[ $(db "SELECT COUNT(*) FROM execution_plans WHERE public_id='$plan' AND enabled=0 AND revision=2") = 1 ]]
[[ $(db "SELECT COUNT(*) FROM audit_events WHERE target='$plan' AND operation='plan.suspended'") = 1 ]]
[[ $(db 'SELECT COUNT(*) FROM runs') = "$runs" ]]
echo 'PASS trigger with revoked adapter suspended atomically without a partial run'
