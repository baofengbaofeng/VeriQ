#!/usr/bin/env bash
# Run on Linux; no database needed for the group ownership checks.
set -euo pipefail
umask 077
scratch=$(mktemp -d)
export VERIQ_ROOT="$scratch/release" VERIQ_CONTROL_DIR="$scratch/control"
export VERIQ_STORE="$scratch/store" VERIQ_DATABASE_URL=unused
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
export VERIQ_REPOSITORY_VOLUME_ID=65a9ac3d-7e0d-4a38-b473-af7085d10c92
export VERIQ_REPOSITORY_MOUNT="$scratch/shared"
mkdir "$VERIQ_REPOSITORY_MOUNT"
for profile in standalone cluster; do
    cp "deploy/$profile/compose.yaml" "$scratch/"
    : >"$scratch/server.env"
    actual=$(VERIQ_SERVER_IMAGE=veriq:test VERIQ_DATA="$scratch" \
        docker compose -f "$scratch/compose.yaml" config --services | sort)
    [[ $actual == $'api\ncompiler\nscheduler\nworker' ]]
    VERIQ_SERVER_IMAGE=veriq:test VERIQ_DATA="$scratch" \
        docker compose -f "$scratch/compose.yaml" config --format json | node --input-type=module -e '
        import assert from "node:assert/strict";
        import { readFileSync } from "node:fs";
        const { services } = JSON.parse(readFileSync(0, "utf8"));
        for (const [role, cfg] of Object.entries(services)) {
            const message = role + " must allow 50s drain + 10s teardown";
            assert.match(cfg.stop_grace_period ?? "", /^(?:1m(?:0s)?|60s)$/, message);
            assert.equal(cfg.environment.VERIQ_SERVER_IMAGE, cfg.image);
            const required = ["maintainer.pub","release.pub","server.json",
                "server.maintainer.sig","server.release.sig"];
            assert.deepEqual(cfg.configs.map((item) => item.target).sort(),
                required.map((file) => "/etc/veriq/centos/" + file).sort());
        }
    '
done
echo 'PASS standalone and cluster compose service inventory'

# Resolve Compose merges and bind defaults before relying on cross-node repository cleanup.
cp deploy/cluster/compose.yaml "$scratch/"
export VERIQ_SERVER_IMAGE=veriq:test
docker compose -f "$scratch/compose.yaml" config --format json | node --input-type=module -e '
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const { services } = JSON.parse(readFileSync(0, "utf8"));
    for (const [role, cfg] of Object.entries(services)) {
        const writers = role === "api" || role === "worker";
        const directory = cfg.environment.VERIQ_REPOSITORIES;
        const volumes = cfg.volumes ?? [];
        assert.equal(cfg.read_only, true);
        if (!writers) {
            assert.equal(directory, undefined);
            assert.equal(volumes.length, 0);
            continue;
        }
        assert.equal(directory, "/var/lib/veriq/repositories");
        assert.equal(cfg.environment.VERIQ_REPOSITORY_VOLUME_ID, process.env.VERIQ_REPOSITORY_VOLUME_ID);
        assert.equal(volumes.length, 1);
        const [mount] = volumes;
        assert.equal(mount.type, "bind");
        assert.equal(mount.target, directory);
        assert.equal(mount.source, process.env.VERIQ_REPOSITORY_MOUNT);
        assert.ok(!mount.read_only);
        assert.ok(!mount.bind.create_host_path);
    }
'
if VERIQ_REPOSITORY_MOUNT= docker compose -f "$scratch/compose.yaml" config --quiet; then exit 1; fi
if VERIQ_REPOSITORY_VOLUME_ID= docker compose -f "$scratch/compose.yaml" config --quiet; then exit 1; fi
echo 'PASS cluster Git evidence scope, shared bind mount and explicit volume identity'
