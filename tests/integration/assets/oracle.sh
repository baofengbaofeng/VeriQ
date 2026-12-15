#!/usr/bin/env bash
# The runner provides the pinned ZIP and host libaio. No production account or
# remote Oracle database is used. The schema must be dedicated to this test.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
[[ ${VERIQ_DATABASE_URL##*/} =~ ^veriq_[a-z0-9_]*test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
export VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24)
export VERIQ_ASSET_KEY=$(openssl rand -hex 32)
export VERIQ_ORIGIN=http://127.0.0.1:13555
export VERIQ_A=$VERIQ_ORIGIN
root=$(mktemp -d)
export VERIQ_STORE="$root/store"
mkdir "$VERIQ_STORE"
name=veriq-oracle-$BASHPID
image=gvenzl/oracle-free:23-slim@sha256:48a3d9db7fa7c2a2fdbdf5fff7502c93e807349a2d625718fe61668cc3daa844
cleanup(){
    if [[ -n ${pid:-} ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    if [[ -n ${container:-} ]]; then docker stop "$container" >/dev/null || true; fi
    rm -rf -- "$root"
}
trap cleanup EXIT
if bash deploy/standalone/install-oracle.sh "$0" "$root/bad"; then exit 1; fi
[[ ! -e $root/bad ]]
bash deploy/standalone/install-oracle.sh "${ORACLE_ZIP:?Pinned offline Oracle Basic Light archive}" "$root/client"
if bash deploy/standalone/install-oracle.sh "$ORACLE_ZIP" "$root/client"; then exit 1; fi
export ORACLE_PASSWORD="Vq1$(openssl rand -hex 12)"
container=$(docker run --rm -d --name "$name" -p 127.0.0.1::1521 -e ORACLE_PASSWORD "$image")
unset ORACLE_PASSWORD
export ORACLE_PORT=$(docker port "$name" 1521/tcp | cut -d: -f2)
for n in {1..100}; do
    docker exec "$name" healthcheck.sh >/dev/null 2>&1 && break
    sleep 3
done
docker exec "$name" healthcheck.sh >/dev/null
export READER_SECRET="Vq1$(openssl rand -hex 12)"
owner="Vq1$(openssl rand -hex 12)"
docker exec -i "$name" sqlplus -s / as sysdba >"$root/schema.log" 2>&1 <<SQL
WHENEVER SQLERROR EXIT FAILURE
SET ECHO OFF VERIFY OFF
ALTER SESSION SET CONTAINER=FREEPDB1;
CREATE USER vq_owner IDENTIFIED BY "$owner" QUOTA 10M ON users;
CREATE USER veriq_reader IDENTIFIED BY "$READER_SECRET";
GRANT CREATE SESSION TO veriq_reader;
CREATE TABLE vq_owner.orders (id VARCHAR2(10) PRIMARY KEY, qty NUMBER, private_note VARCHAR2(100));
INSERT INTO vq_owner.orders VALUES ('z',7,'fixture');
INSERT INTO vq_owner.orders VALUES ('a',3,'fixture');
COMMIT;
CREATE VIEW vq_owner.public_rows AS SELECT id AS row_key, JSON_OBJECT('key' VALUE id,'quantity' VALUE qty RETURNING VARCHAR2(4000)) AS row_json FROM vq_owner.orders;
GRANT SELECT ON vq_owner.public_rows TO veriq_reader;
CREATE SYNONYM veriq_reader.veriq_dataset FOR vq_owner.public_rows;
EXIT SUCCESS
SQL
unset owner
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test >/dev/null
VERIQ_ASSET_SOURCES=$(node -e '
const source={kind:"ORACLE",username:"veriq_reader",password:process.env.READER_SECRET,url:"127.0.0.1:"+process.env.ORACLE_PORT+"/FREEPDB1"};
console.log(JSON.stringify({orders:{...source,workspace:10000},foreign:{...source,workspace:20000}}));')
export VERIQ_ASSET_SOURCES
unset READER_SECRET
LD_LIBRARY_PATH="$root/client${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen 127.0.0.1:13555 &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready" >/dev/null
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs ORACLE
