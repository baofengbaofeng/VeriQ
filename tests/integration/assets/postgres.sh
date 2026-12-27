#!/usr/bin/env bash
# Requires the Server and Admin binaries, Docker, Node 24 and an empty MySQL
# schema dedicated to this test. A fresh bootstrap creates workspace 10000.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
test_url='^mysql://[^/@?#[:space:]]+@127[.]0[.]0[.]1:[0-9]+/veriq_[a-z0-9_]*test$'
[[ ${VERIQ_DATABASE_URL:-} =~ $test_url ]] ||
    { echo "Use an isolated veriq_*test database on loopback" >&2; exit 2; }
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
image="veriq-ci-postgres:$(openssl rand -hex 12)"
VERIQ_STORE=$(mktemp -d)
container=''
pid=''
cleanup() {
    if [[ -n ${pid:-} ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    if [[ -n $container ]]; then docker stop "$container" >/dev/null || true; fi
    rm -rf -- "$VERIQ_STORE"
    # Docker may still be auto-removing the stopped container and holding its image.
    for attempt in {1..5}; do
        docker image rm "$image" >/dev/null 2>&1 && return 0
        docker image inspect "$image" >/dev/null 2>&1 || return 0
        sleep 1
    done
    echo "Could not remove temporary image $image" >&2
    exit 1
}
trap cleanup EXIT
docker build --platform linux/amd64 -q -f deploy/centos/postgres/Dockerfile -t "$image" deploy/centos >/dev/null
container=$(docker run --pull=never --platform linux/amd64 --rm -d -p 127.0.0.1::5432 "$image")
PG_PORT=$(docker port "$container" 5432/tcp | cut -d: -f2)
[[ $PG_PORT =~ ^[0-9]+$ ]]
for n in {1..45}; do
    docker exec "$container" pg_isready -U postgres >/dev/null && break
    sleep 1
done
docker exec "$container" pg_isready -U postgres >/dev/null
# Pass passwords only to psql via this one exec, outside image layers and
# container configuration. The bootstrap connection uses local peer auth.
POSTGRES_PASSWORD=$(openssl rand -hex 24)
PGROLE_SECRET=$(openssl rand -hex 24)
POSTGRES_PASSWORD="$POSTGRES_PASSWORD" PGROLE_SECRET="$PGROLE_SECRET" \
    docker exec -i -e POSTGRES_PASSWORD -e PGROLE_SECRET "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres <<'SQL'
\getenv superuser_password POSTGRES_PASSWORD
\getenv reader_password PGROLE_SECRET
ALTER ROLE postgres PASSWORD :'superuser_password';
CREATE ROLE veriq_reader LOGIN PASSWORD :'reader_password';
CREATE TABLE orders (id text PRIMARY KEY, qty int);
INSERT INTO orders VALUES ('z',7),('a',3);
CREATE VIEW veriq_dataset AS SELECT id AS row_key, jsonb_build_object('key',id,'quantity',qty) AS row_json FROM orders;
GRANT SELECT ON veriq_dataset TO veriq_reader;
SQL
unset POSTGRES_PASSWORD
# A local socket must never hide a host authentication or permission regression.
psql_reader=(psql -X -w -h 127.0.0.1 -U veriq_reader -d postgres -v ON_ERROR_STOP=1 -Atc)
if docker exec "$container" "${psql_reader[@]}" 'SELECT 1' >/dev/null 2>&1; then
    echo "PostgreSQL accepted a passwordless TCP connection" >&2
    exit 1
fi
access=$(PGPASSWORD="$PGROLE_SECRET" docker exec -e PGPASSWORD "$container" "${psql_reader[@]}" \
    "SELECT count(*),has_table_privilege('orders','SELECT'),has_table_privilege('orders','INSERT')
     FROM veriq_dataset")
[[ $access == '2|f|f' ]]
VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24)
VERIQ_ASSET_KEY=$(openssl rand -hex 32)
api_port=$(node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{
    console.log(s.address().port);s.close()
})')
export VERIQ_STORE VERIQ_ADMIN_PASSWORD VERIQ_ASSET_KEY
export VERIQ_ORIGIN="http://127.0.0.1:$api_port"
export VERIQ_A=$VERIQ_ORIGIN
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test >/dev/null
VERIQ_ASSET_SOURCES=$(PGROLE_SECRET="$PGROLE_SECRET" PG_PORT="$PG_PORT" node -e '
const source = { kind: "POSTGRESQL",
    url: "postgres://veriq_reader:" + process.env.PGROLE_SECRET +
        "@127.0.0.1:" + process.env.PG_PORT + "/postgres?sslmode=disable" };
console.log(JSON.stringify({orders: {...source, workspace: 10000}, foreign: {...source, workspace: 20000}}));')
export VERIQ_ASSET_SOURCES
unset PGROLE_SECRET
env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen "127.0.0.1:$api_port" &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready" >/dev/null
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs
# Keep the API running to exercise stale connections as the original grant disappears.
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -c 'REVOKE SELECT ON veriq_dataset FROM veriq_reader'
node tests/integration/assets/snapshot.mjs POSTGRESQL revoked
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -c 'GRANT SELECT ON veriq_dataset TO veriq_reader'
node tests/integration/assets/snapshot.mjs
docker stop "$container" >/dev/null
container=''
node tests/integration/assets/snapshot.mjs POSTGRESQL offline
