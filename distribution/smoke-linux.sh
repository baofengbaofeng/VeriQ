#!/usr/bin/env bash
# Run in a dedicated Xvfb session with a fresh disposable MySQL schema.
# Usage: distribution/smoke-linux.sh /absolute/package-dir /trusted/public.pem
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ $# == 2 && $1 == /* && $2 == /* && \
    $VERIQ_DATABASE_URL =~ ^mysql://[^/]+@127\.0\.0\.1:[0-9]+/veriq_install_[a-z0-9_]+_test$ ]]
: "${DISPLAY:?dedicated Xvfb display required}"
folder=$1 key=$2
scratch=$(mktemp -d)
server= agent= desktop=
stop() {
    if [[ -n $1 ]]; then
        kill -TERM "$1" 2>/dev/null || true
        wait "$1" || true
    fi
}
cleanup() {
    stop "$desktop"; stop "$agent"; stop "$server"
    rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
for product in cli server runtime desktop;do
    mkdir "$scratch/$product"
    echo "operator data" > "$scratch/$product/keep"
done
install_product() {
    local product=$1 archive
    local -a files=("$folder"/veriq-"$1"-*-linux-x64.tar.gz)
    [[ ${#files[@]} == 1 && -f ${files[0]} ]]
    archive=${files[0]}
    if [[ $product == server ]]; then
        deploy/standalone/install.sh "$archive" "$key" "$scratch/server"
    else
        node distribution/release.mjs install --product "$product" --root "$scratch/$product" \
            --archive "$archive" --key "$key"
    fi
}
uninstall_product() {
    node "$scratch/$1/current/distribution/release.mjs" uninstall --product "$1" --root "$scratch/$1"
    [[ ! -L $scratch/$1/current && $(cat "$scratch/$1/keep") == "operator data" ]]
}
install_product cli
install_product server
install_product runtime
export VERIQ_ROOT=$scratch/server/current VERIQ_STORE=$scratch/store
# The installed Server needs the verified image inputs. CI databases are never packaged.
for input in cluster/Dockerfile cluster/Dockerfile.dockerignore centos/vault.repo \
    cluster/compose.yaml standalone/compose.yaml; do
    cmp "deploy/$input" "$VERIQ_ROOT/deploy/$input"
done
[[ $(ls -A "$VERIQ_ROOT/deploy/centos") == $'images.mjs\nvault.repo' ]] || exit 1
for product in server runtime; do
    cmp deploy/centos/images.mjs "$scratch/$product/current/deploy/centos/images.mjs"
done
export VERIQ_LISTEN=127.0.0.1:${VERIQ_INSTALL_PORT:-13147}
export VERIQ_ORIGIN=http://$VERIQ_LISTEN VERIQ_SERVER=http://$VERIQ_LISTEN
export VERIQ_MAINTENANCE_URL=$VERIQ_DATABASE_URL VERIQ_ADMIN_EMAIL=admin@example.test
export VERIQ_ADMIN_PASSWORD=$(openssl rand -hex 24) VERIQ_ASSET_KEY=$(openssl rand -hex 32)
unset VERIQ_S3_BUCKET VERIQ_MODE VERIQ_DELIVERY_TARGETS VERIQ_EVIDENCE_SOURCES
"$VERIQ_ROOT/deploy/standalone/start.sh" --init >"$scratch/server.log" 2>&1 &
server=$!
for n in {1..90};do
    kill -0 "$server"
    if curl -fs "$VERIQ_ORIGIN/ready" >/dev/null;then break;fi
    sleep 1
done
kill -0 "$server"
curl -fsS "$VERIQ_ORIGIN/ready"
if deploy/standalone/install.sh --uninstall "$scratch/server" 2>"$scratch/busy";then exit 1;fi
grep -q active "$scratch/busy"
export VERIQ_PROFILE=$scratch/profile VERIQ_TOKEN_FILE=$scratch/device
node --input-type=module <<'JS' >"$scratch/session"
import fs from "node:fs";
import assert from "node:assert/strict";
const env=process.env;
async function post(path,body,token){
    const r=await fetch(env.VERIQ_SERVER+"/api/v1/"+path,{
        method:"POST",redirect:"error",headers:{"content-type":"application/json",
        ...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body)});
    assert.equal(r.status,200);
    return r.json();
}
const login=await post("login",{email:env.VERIQ_ADMIN_EMAIL,password:env.VERIQ_ADMIN_PASSWORD});
const w=login.workspaces[0].workspaceId;
const grant=await post("workspaces/"+w+"/devices",{name:"Installed runtime",quota:1},login.token);
const runtime=await post("runtime/enroll",{enrollmentToken:grant.enrollmentToken});
fs.writeFileSync(env.VERIQ_TOKEN_FILE,runtime.token,{mode:0o600});
console.log(w,runtime.runtimeId);
JS
unset VERIQ_ADMIN_PASSWORD VERIQ_DATABASE_URL VERIQ_MAINTENANCE_URL VERIQ_ASSET_KEY
read -r VERIQ_WORKSPACE VERIQ_DEVICE <"$scratch/session"
export VERIQ_WORKSPACE VERIQ_DEVICE
"$scratch/runtime/current/bin/veriq-agent" >"$scratch/agent.log" 2>&1 &
agent=$!
cli=$scratch/cli/current/bin/veriq
"$cli" --version
for n in {1..90};do
    kill -0 "$agent"
    if "$cli" local status >"$scratch/status" 2>/dev/null && \
        grep -Eq '"online" *: *true' "$scratch/status"; then break;fi
    sleep 1
done
grep -Eq '"online" *: *true' "$scratch/status"
stop "$agent"; agent=
stop "$server"; server=
uninstall_product runtime
uninstall_product cli
uninstall_product server
echo "PASS signed server installation, live upgrade guard, IPC and preserved operator data"

install_product desktop
mkdir "$scratch/home"
HOME=$scratch/home "$scratch/desktop/current/bin/veriq-desktop" >"$scratch/desktop.log" 2>&1 &
desktop=$!
for n in {1..45};do
    kill -0 "$desktop"
    xwininfo -root -tree >"$scratch/windows"
    if grep -qi veriq "$scratch/windows";then break;fi
    sleep 1
done
grep -qi veriq "$scratch/windows"
kill -0 "$desktop"
stop "$desktop"; desktop=
uninstall_product desktop
echo "PASS signed desktop installation, X11 window and preserved operator data"
