#!/usr/bin/env bash
# Requires the Server and Admin binaries, Docker, Node 24 and an empty MySQL
# schema dedicated to this test. A fresh bootstrap creates workspace 10000.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
[[ ${VERIQ_DATABASE_URL##*/} =~ ^veriq_[a-z0-9_]*test$ ]] || { echo "Use an isolated veriq_*test database" >&2; exit 2; }
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
name="veriq-source-$BASHPID"
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export PGROLE_SECRET=$(openssl rand -hex 24)
export VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24)
export VERIQ_ASSET_KEY=$(openssl rand -hex 32)
export VERIQ_ORIGIN=http://127.0.0.1:13549
export VERIQ_A=$VERIQ_ORIGIN
export VERIQ_STORE=$(mktemp -d)
docker run --rm -d --name "$name" -p 127.0.0.1:15547:5432 -e POSTGRES_PASSWORD \
    postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67 >/dev/null
cleanup() {
    if [[ -n ${pid:-} ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    docker stop "$name" >/dev/null
    rm -rf -- "$VERIQ_STORE"
}
trap cleanup EXIT
for n in {1..45}; do
    docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null && break
    sleep 1
done
docker exec -i "$name" psql -v ON_ERROR_STOP=1 -U postgres <<SQL
CREATE ROLE veriq_reader LOGIN PASSWORD '$PGROLE_SECRET';
CREATE TABLE orders (id text PRIMARY KEY, qty int);
INSERT INTO orders VALUES ('z',7),('a',3);
CREATE VIEW veriq_dataset AS SELECT id AS row_key, jsonb_build_object('key',id,'quantity',qty) AS row_json FROM orders;
GRANT SELECT ON veriq_dataset TO veriq_reader;
SQL
unset POSTGRES_PASSWORD
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test
export VERIQ_ASSET_SOURCES=$(node -e '
const source = { kind: "POSTGRESQL", url: "postgres://veriq_reader:" + process.env.PGROLE_SECRET + "@127.0.0.1:15547/postgres?sslmode=disable" };
console.log(JSON.stringify({orders: {...source, workspace: 10000}, foreign: {...source, workspace: 20000}}));')
unset PGROLE_SECRET
env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen 127.0.0.1:13549 &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready"
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs
