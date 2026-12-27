#!/usr/bin/env bash
# Produce Server binaries for glibc 2.28. The signing key stays on the host.
# Run from a clean checkout. Only tracked build inputs and locked crates enter the compiler.
set -euo pipefail
cd "$(dirname "$0")/.."
out=${1:?Expected an empty output directory}
[[ -d $out && ! -L $out && -z $(ls -A "$out") ]] || exit 2
out=$(cd "$out" && pwd -P)
sysroot=${VERIQ_LINUX_SYSROOT:-$(rustc --print sysroot)}
[[ $sysroot == /* && -x "$sysroot/bin/rustc" && -x "$sysroot/bin/cargo" ]] || exit 2
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
git ls-files -z -- Cargo.toml Cargo.lock rust-toolchain.toml apps/{agent,cli,mcp,server,supervisor} crates \
    database contracts third_party/sqlx-* distribution/engines.generated.json \
    packages/runner-worker/src/engine.generated.ts \
    packages/contracts/schemas packages/contracts/fixtures |
    COPYFILE_DISABLE=1 tar -cf - --null -T - | tar -C "$stage" -xf -
(
    cd "$stage"
    mkdir .cargo
    cargo vendor --locked --versioned-dirs vendor > .cargo/config.toml
)
builder=$(docker build --quiet --platform linux/amd64 -f deploy/centos/builder/Dockerfile deploy/centos)
docker run --rm --pull never --network none --cap-drop ALL --security-opt no-new-privileges \
    --platform linux/amd64 --user "$(id -u):$(id -g)" \
    --mount "type=bind,src=$sysroot,dst=/toolchain,readonly" \
    --mount "type=bind,src=$stage,dst=/source,readonly" \
    --mount "type=bind,src=$out,dst=/output" \
    --env "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}" --env SOURCE_DATE_EPOCH=0 --env LC_ALL=C --env TZ=UTC \
    "$builder" bash -euc '
        rustc -Vv | grep -Fx "host: x86_64-unknown-linux-gnu"
        expected=$(grep "^channel " rust-toolchain.toml | cut -d \" -f 2)
        rustc -Vv | grep -Fx "release: $expected"
        cargo build --offline --locked --release --bins \
            -p veriq-server -p veriq-mcp -p veriq-agent -p veriq-supervisor -p veriq \
            --features veriq-server/s3,veriq-server/mongodb,veriq-server/oracle
        for program in veriq veriq-{server,admin,worker,scheduler,compiler,mcp,agent,supervisor}; do
            /lib64/ld-linux-x86-64.so.2 --list "$CARGO_TARGET_DIR/release/$program" >/dev/null
            install -m 0755 "$CARGO_TARGET_DIR/release/$program" /output/
        done
    '
