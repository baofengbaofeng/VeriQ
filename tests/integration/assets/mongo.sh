#!/usr/bin/env bash
# Run after cargo build --locked -p veriq-server --features mongodb.
# Require a fresh veriq_*test schema. All database traffic stays on loopback.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
[[ ${VERIQ_DATABASE_URL##*/} =~ ^veriq_[a-z0-9_]*test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
bin=${VERIQ_TEST_BIN:-${CARGO_TARGET_DIR:-target}/debug}
export MONGO_INITDB_ROOT_USERNAME=local_admin
export MONGO_INITDB_ROOT_PASSWORD=$(openssl rand -hex 24)
export READER_SECRET=$(openssl rand -hex 24)
export VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24)
export VERIQ_ASSET_KEY=$(openssl rand -hex 32)
export VERIQ_ORIGIN=http://127.0.0.1:13554
export VERIQ_A=$VERIQ_ORIGIN
export VERIQ_STORE=$(mktemp -d)
name=veriq-mongo-$BASHPID
image=mongo:8.0.12-noble@sha256:258ab0a4c63cc4c9ae1bbc65d7e3a431cfe9794d8a5c6d6e050bb85f7e2e63ae
docker run --rm -d --name "$name" -p 127.0.0.1::27017 -e MONGO_INITDB_ROOT_USERNAME \
    -e MONGO_INITDB_ROOT_PASSWORD "$image" > /dev/null
cleanup(){
    if [[ -n ${pid:-} ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
    docker stop "$name" >/dev/null
    rm -rf -- "$VERIQ_STORE"
}
trap cleanup EXIT
export MONGO_PORT=$(docker port "$name" 27017/tcp | cut -d: -f2)
# The image starts an unauthenticated temporary process during bootstrap.
# A ping from that process must not authorize seeding or opening the API.
ready=false
for n in {1..60}; do
    if docker exec "$name" sh -c 'test "$(cat /proc/1/comm)" = mongod' &&
        docker exec "$name" mongosh --quiet --eval '
          db.getSiblingDB("admin").auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
          if (!db.adminCommand({connectionStatus:1}).authInfo.authenticatedUsers.length) quit(1);
        ' >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 1
done
[[ $ready == true ]] || { echo 'MongoDB readiness timeout' >&2; exit 1; }
# Pass secrets through the private process environment. The API account gets
# only find on the projected collection, with no privilege on the source.
docker exec -e READER_SECRET "$name" mongosh --quiet --eval '
    const admin = db.getSiblingDB("admin");
    admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME,process.env.MONGO_INITDB_ROOT_PASSWORD);
    const data=db.getSiblingDB("orders");
    data.raw.insertMany([{key:"z",quantity:7,privateNote:"fixture"},{key:"a",quantity:3,privateNote:"fixture"}]);
    data.createView("veriq_dataset","raw",[{$project:{_id:0,key:1,quantity:1}}]);
    data.createRole({role:"dataset_only",privileges:[{resource:{db:"orders",collection:"veriq_dataset"},actions:["find"]}],roles:[]});
    data.createUser({user:"veriq_reader",pwd:process.env.READER_SECRET,roles:["dataset_only"]});
' >/dev/null
docker exec -e READER_SECRET "$name" mongosh --quiet --eval '
    const data=db.getSiblingDB("orders");
    data.auth("veriq_reader",process.env.READER_SECRET);
    if(data.veriq_dataset.find().toArray().length!==2)throw Error("view unavailable");
    for(const command of [{find:"raw",filter:{}},{insert:"raw",documents:[{key:"bad"}]}]){
        try{data.runCommand(command);throw Error("reader exceeded grant");}
        catch(e){if(e.code!==13)throw e;}
    }
' >/dev/null
unset MONGO_INITDB_ROOT_PASSWORD
"$bin/veriq-admin" migrate
"$bin/veriq-admin" init --email admin@example.test >/dev/null
VERIQ_ASSET_SOURCES=$(node -e '
const source={kind:"MONGODB",url:"mongodb://veriq_reader:"+process.env.READER_SECRET+"@127.0.0.1:"+process.env.MONGO_PORT+"/orders?directConnection=true&serverSelectionTimeoutMS=4000"};
console.log(JSON.stringify({orders:{...source,workspace:10000},foreign:{...source,workspace:20000}}));')
export VERIQ_ASSET_SOURCES
unset READER_SECRET
env -u VERIQ_ADMIN_PASSWORD -u MYSQL_PWD "$bin/veriq-server" --listen 127.0.0.1:13554 &
pid=$!
unset VERIQ_ASSET_SOURCES
curl --retry 10 --retry-connrefused --retry-delay 1 -fsS "$VERIQ_ORIGIN/ready" >/dev/null
kill -0 "$pid"
node tests/integration/assets/snapshot.mjs MONGODB
