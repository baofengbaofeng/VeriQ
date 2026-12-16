#!/usr/bin/env bash
# Run on Linux; no database needed for the group ownership checks.
set -euo pipefail
umask 077
scratch=$(mktemp -d)
export VERIQ_ROOT="$scratch/release" VERIQ_CONTROL_DIR="$scratch/control" VERIQ_STORE="$scratch/store" VERIQ_DATABASE_URL=unused
mkdir -p "$VERIQ_ROOT/bin" "$VERIQ_CONTROL_DIR"
cleanup() {
    if [[ -n ${group:-} ]]; then kill -TERM "$group" 2>/dev/null || true; wait "$group" || true; fi
    rm -rf -- "$scratch"
}
trap cleanup EXIT
printf '#!/bin/sh\nexit 0\n' >"$VERIQ_ROOT/bin/veriq-admin"
for name in server worker scheduler compiler; do
    cat >"$VERIQ_ROOT/bin/veriq-$name" <<'ROLE'
#!/bin/sh
test -z "$VERIQ_ADMIN_PASSWORD$VERIQ_MAINTENANCE_URL" || exit 1
echo "$$" >"$VERIQ_CONTROL_DIR/${0##*/}"
exec sleep 40
ROLE
done
chmod +x "$VERIQ_ROOT"/bin/*
start=deploy/standalone/start.sh
stop=deploy/standalone/stop.sh
VERIQ_MAINTENANCE_URL=unused VERIQ_ADMIN_PASSWORD=test VERIQ_ADMIN_EMAIL=test@example.org "$start" --init &
group=$!
for i in {1..100}; do
    if [[ $(find "$VERIQ_CONTROL_DIR" -name 'veriq-*' | wc -l) == 4 ]]; then break; fi
    sleep .05
done
[[ $(find "$VERIQ_CONTROL_DIR" -name 'veriq-*' | wc -l) == 4 ]]
if "$start"; then exit 1; fi
ln -s "$VERIQ_CONTROL_DIR" "$scratch/wrong"
if VERIQ_CONTROL_DIR="$scratch/wrong" "$stop"; then exit 1; fi
kill -0 "$group"
"$stop"
wait "$group"
group=
"$stop"
[[ ! -e $VERIQ_CONTROL_DIR/stop ]]
for file in "$VERIQ_CONTROL_DIR"/veriq-*; do
    if kill -0 "$(cat "$file")" 2>/dev/null; then exit 1; fi
done
echo 'PASS standalone start, duplicate exclusion, scoped stop, group reap and idempotent stop'
for profile in standalone cluster; do
    cp "deploy/$profile/compose.yaml" "$scratch/"
    : >"$scratch/server.env"
    actual=$(VERIQ_SERVER_IMAGE=veriq:test VERIQ_DATA="$scratch" docker compose -f "$scratch/compose.yaml" config --services | sort)
    [[ $actual == $'api\ncompiler\nscheduler\nworker' ]]
done
echo 'PASS standalone and cluster compose service inventory'
