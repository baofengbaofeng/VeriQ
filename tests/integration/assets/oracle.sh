#!/usr/bin/env bash
# The runner provides the pinned ZIP and host libaio. No production account or
# remote Oracle database is used. The schema must be dedicated to this test.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
test_url='^mysql://[^/@?#[:space:]]+@127[.]0[.]0[.]1:[0-9]+/veriq_[a-z0-9_]*test$'
[[ ${VERIQ_DATABASE_URL:-} =~ $test_url ]] ||
    { echo "Use an isolated veriq_*test database on loopback" >&2; exit 2; }
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
export VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24)
export VERIQ_ASSET_KEY=$(openssl rand -hex 32)
export VERIQ_ORIGIN=http://127.0.0.1:13555
export VERIQ_A=$VERIQ_ORIGIN
root=$(mktemp -d)
export VERIQ_STORE="$root/store"
mkdir "$VERIQ_STORE"
image="veriq-ci-oracle:$(openssl rand -hex 12)"
container=''
pid=''
cleanup(){
    if [[ -n ${pid:-} ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    if [[ -n ${container:-} ]]; then docker stop "$container" >/dev/null || true; fi
    rm -rf -- "$root"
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
if bash deploy/standalone/install-oracle.sh "$0" "$root/bad"; then exit 1; fi
[[ ! -e $root/bad ]] || exit 1
bash deploy/standalone/install-oracle.sh "${ORACLE_ZIP:?Pinned offline Oracle Basic Light archive}" "$root/client"
if bash deploy/standalone/install-oracle.sh "$ORACLE_ZIP" "$root/client"; then exit 1; fi
# Build only for this integration run. The internal fixture is never pushed.
docker build --platform linux/amd64 -q -f deploy/centos/oracle/Dockerfile -t "$image" deploy/centos >/dev/null
export ORACLE_PASSWORD="Vq1$(openssl rand -hex 12)"
container=$(docker run --platform linux/amd64 --pull=never --rm -d -p 127.0.0.1::1521 -e ORACLE_PASSWORD "$image")
unset ORACLE_PASSWORD
ORACLE_PORT=$(docker port "$container" 1521/tcp | cut -d: -f2)
[[ $ORACLE_PORT =~ ^[0-9]+$ ]] || exit 1
export ORACLE_PORT
docker exec "$container" grep -Fx 'CentOS Linux release 8.4.2105' /etc/centos-release
for n in {1..100}; do
    docker exec "$container" healthcheck.sh >/dev/null 2>&1 && break
    docker container inspect --format '{{.State.Running}}' "$container" | grep -Fxq true || exit 1
    sleep 3
done
docker exec "$container" healthcheck.sh >/dev/null
export READER_SECRET="Vq1$(openssl rand -hex 12)"
owner="Vq1$(openssl rand -hex 12)"
docker exec -i "$container" sqlplus -s / as sysdba >"$root/schema.log" 2>&1 <<SQL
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
CREATE VIEW vq_owner.public_rows AS SELECT id AS row_key, \
JSON_OBJECT('key' VALUE id,'quantity' VALUE qty RETURNING VARCHAR2(4000)) AS row_json FROM vq_owner.orders;
GRANT SELECT ON vq_owner.public_rows TO veriq_reader;
CREATE SYNONYM veriq_reader.veriq_dataset FOR vq_owner.public_rows;
EXIT SUCCESS
SQL
unset owner
# Verify the reader via the same PDB service before testing connector snapshots.
# An unexpectedly allowed write must leave the fixtures intact.
docker exec -i "$container" sqlplus -L -s /nolog >"$root/reader.log" 2>&1 <<SQL
WHENEVER SQLERROR EXIT FAILURE ROLLBACK
SET ECHO OFF VERIFY OFF
CONNECT veriq_reader/"$READER_SECRET"@//127.0.0.1:1521/FREEPDB1
SET SERVEROUTPUT ON
DECLARE
    rows_seen NUMBER;
    -- 26ai can report the missing object privilege when another grant exists.
    missing_privilege EXCEPTION;
    PRAGMA EXCEPTION_INIT(missing_privilege, -41900);
    no_access EXCEPTION;
    PRAGMA EXCEPTION_INIT(no_access, -1031);
    not_visible EXCEPTION;
    PRAGMA EXCEPTION_INIT(not_visible, -942);
BEGIN
    SELECT COUNT(*) INTO rows_seen FROM veriq_dataset WHERE row_key IN ('a', 'z');
    IF rows_seen <> 2 THEN RAISE_APPLICATION_ERROR(-20001, 'Expected two public rows'); END IF;
    BEGIN
        EXECUTE IMMEDIATE 'SELECT COUNT(private_note) FROM vq_owner.orders' INTO rows_seen;
        RAISE_APPLICATION_ERROR(-20002, 'Unexpected access to private data');
    EXCEPTION WHEN not_visible OR no_access OR missing_privilege THEN NULL;
    END;
    BEGIN
        EXECUTE IMMEDIATE 'UPDATE vq_owner.orders SET qty = 0';
        RAISE_APPLICATION_ERROR(-20003, 'Unexpected write access');
    EXCEPTION WHEN not_visible OR no_access OR missing_privilege THEN NULL;
    END;
    DBMS_OUTPUT.PUT_LINE('Reader permissions verified');
END;
/
EXIT SUCCESS ROLLBACK
SQL
grep -Fx 'Reader permissions verified' "$root/reader.log"
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test >/dev/null
VERIQ_ASSET_SOURCES=$(node -e '
const source={kind:"ORACLE",username:"veriq_reader",password:process.env.READER_SECRET,
    url:"127.0.0.1:"+process.env.ORACLE_PORT+"/FREEPDB1"};
console.log(JSON.stringify({orders:{...source,workspace:10000},foreign:{...source,workspace:20000}}));')
export VERIQ_ASSET_SOURCES
unset READER_SECRET
LD_LIBRARY_PATH="$root/client${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen 127.0.0.1:13555 &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready" >/dev/null
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs ORACLE
