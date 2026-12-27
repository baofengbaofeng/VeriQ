#!/usr/bin/env bash
# Run after cargo build --locked -p veriq-server --features mongodb.
# Require a fresh veriq_*test schema. All database traffic stays on loopback.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
test_url='^mysql://[^/@?#[:space:]]+@127[.]0[.]0[.]1:[0-9]+/veriq_[a-z0-9_]*test$'
[[ ${VERIQ_DATABASE_URL:-} =~ $test_url ]] ||
    { echo "Use an isolated veriq_*test database on loopback" >&2; exit 2; }
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
image="veriq-ci-mongo:$(openssl rand -hex 12)"
VERIQ_STORE=$(mktemp -d)
container=''
pid=''
cleanup(){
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
docker build --platform linux/amd64 -q -f deploy/centos/mongo/Dockerfile -t "$image" deploy/centos >/dev/null
container=$(docker run --pull=never --platform linux/amd64 --rm -d -p 127.0.0.1::27017 "$image")
MONGO_PORT=$(docker port "$container" 27017/tcp | cut -d: -f2)
[[ $MONGO_PORT =~ ^[0-9]+$ ]]
# Keep authorization on throughout startup. A ping only allows attempting
# local bootstrap. Authenticate the first administrator before any seeding.
shell=(mongosh --quiet --norc --host 127.0.0.1 --eval)
ready=false
for n in {1..60}; do
    if docker exec "$container" sh -c 'test "$(cat /proc/1/comm)" = mongod' &&
        docker exec "$container" "${shell[@]}" 'if (!db.adminCommand({ping:1}).ok) quit(1)' >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 1
done
[[ $ready == true ]] || { echo 'MongoDB readiness timeout' >&2; exit 1; }
# Clear inherited export attributes. Only selected docker exec calls receive these credentials.
unset MONGO_INITDB_ROOT_USERNAME MONGO_INITDB_ROOT_PASSWORD READER_SECRET
MONGO_INITDB_ROOT_USERNAME=local_admin
MONGO_INITDB_ROOT_PASSWORD=$(openssl rand -hex 24)
READER_SECRET=$(openssl rand -hex 24)
# Pass secrets only to the in-container shell. Never store them in image
# layers, command arguments or the long-lived mongod configuration.
MONGO_INITDB_ROOT_USERNAME="$MONGO_INITDB_ROOT_USERNAME" MONGO_INITDB_ROOT_PASSWORD="$MONGO_INITDB_ROOT_PASSWORD" \
    READER_SECRET="$READER_SECRET" docker exec -e MONGO_INITDB_ROOT_USERNAME -e MONGO_INITDB_ROOT_PASSWORD \
    -e READER_SECRET "$container" "${shell[@]}" '
    const admin = db.getSiblingDB("admin");
    const user = process.env.MONGO_INITDB_ROOT_USERNAME;
    admin.createUser({user,pwd:process.env.MONGO_INITDB_ROOT_PASSWORD,roles:[{role:"root",db:"admin"}]});
    admin.auth(user,process.env.MONGO_INITDB_ROOT_PASSWORD);
    const authenticated=admin.runCommand({connectionStatus:1}).authInfo.authenticatedUsers;
    if(!authenticated.some(u=>u.user===user && u.db==="admin")) quit(1);
    const data=db.getSiblingDB("orders");
    data.raw.insertMany([{key:"z",quantity:7,privateNote:"fixture"},{key:"a",quantity:3,privateNote:"fixture"}]);
    data.createView("veriq_dataset","raw",[{$project:{_id:0,key:1,quantity:1}}]);
    data.createRole({role:"dataset_only",
        privileges:[{resource:{db:"orders",collection:"veriq_dataset"},actions:["find"]}],roles:[]});
    data.createUser({user:"veriq_reader",pwd:process.env.READER_SECRET,roles:["dataset_only"]});
' >/dev/null
READER_SECRET="$READER_SECRET" docker exec -e READER_SECRET "$container" "${shell[@]}" '
    const data=db.getSiblingDB("orders");
    try{data.runCommand({find:"veriq_dataset",filter:{}});throw Error("anonymous read allowed");}
    catch(e){if(e.code!==13)throw e;}
    data.auth("veriq_reader",process.env.READER_SECRET);
    if(data.veriq_dataset.find().toArray().length!==2)throw Error("view unavailable");
    for(const command of [{find:"raw",filter:{}},{insert:"raw",documents:[{key:"bad"}]}]){
        try{data.runCommand(command);throw Error("reader exceeded grant");}
        catch(e){if(e.code!==13)throw e;}
    }
' >/dev/null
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
VERIQ_ASSET_SOURCES=$(READER_SECRET="$READER_SECRET" MONGO_PORT="$MONGO_PORT" node -e '
const source={kind:"MONGODB",
    url:"mongodb://veriq_reader:"+process.env.READER_SECRET+
        "@127.0.0.1:"+process.env.MONGO_PORT+"/orders?directConnection=true&serverSelectionTimeoutMS=4000"};
console.log(JSON.stringify({orders:{...source,workspace:10000},foreign:{...source,workspace:20000}}));')
export VERIQ_ASSET_SOURCES
unset READER_SECRET
env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen "127.0.0.1:$api_port" &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready" >/dev/null
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs MONGODB
# Revoke only the test reader's scoped role. Keep administration outside the API environment.
set_reader_access() {
    MONGO_INITDB_ROOT_USERNAME="$MONGO_INITDB_ROOT_USERNAME" MONGO_INITDB_ROOT_PASSWORD="$MONGO_INITDB_ROOT_PASSWORD" \
        ACCESS="$1" docker exec -e MONGO_INITDB_ROOT_USERNAME -e MONGO_INITDB_ROOT_PASSWORD -e ACCESS \
        "$container" "${shell[@]}" '
        const admin = db.getSiblingDB("admin");
        admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
        const data = db.getSiblingDB("orders");
        if (process.env.ACCESS === "revoke") data.revokeRolesFromUser("veriq_reader", ["dataset_only"]);
        else data.grantRolesToUser("veriq_reader", ["dataset_only"]);
    ' >/dev/null
}
set_reader_access revoke
node tests/integration/assets/snapshot.mjs MONGODB revoked
set_reader_access grant
unset MONGO_INITDB_ROOT_USERNAME MONGO_INITDB_ROOT_PASSWORD
node tests/integration/assets/snapshot.mjs MONGODB
docker stop "$container" >/dev/null
container=''
node tests/integration/assets/snapshot.mjs MONGODB offline
