#!/usr/bin/env bash
# Build an individual Linux candidate, or the complete four-product set.
# Run from a clean checkout with the pinned tools and OS libraries installed.
# The key argument is a path to an external Ed25519 PEM file.
set -euo pipefail
cd "$(dirname "$0")/.."
product=${1:?Expected server, runtime, desktop, cli or all}
out=${2:?Expected output directory}
key=${3:?Expected signing key file}
test -r "$key"
test "$(uname -sm)" = "Linux x86_64"
export SOURCE_DATE_EPOCH=0 LC_ALL=C TZ=UTC CARGO_INCREMENTAL=0
export PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-"$HOME/.cache/ms-playwright"}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$PWD/target"}
case $product in
    all) products=(cli runtime server desktop) ;;
    server|runtime|desktop|cli) products=("$product") ;;
    *) printf 'Unknown product %s\n' "$product" >&2; exit 2 ;;
esac
# Offline metadata collection reads the complete selected platform graph.
cargo fetch --locked --target x86_64-unknown-linux-gnu
if [[ $product != cli ]]; then
    pnpm install --frozen-lockfile
fi
if [[ $product == all || $product == desktop ]]; then
    cargo fetch --locked --target x86_64-unknown-linux-gnu --manifest-path apps/desktop/src-tauri/Cargo.toml
    pnpm --filter @veriq/runner-worker exec playwright install chromium
elif [[ $product == runtime || $product == server ]]; then
    pnpm --filter @veriq/runner-worker exec playwright install --only-shell chromium
fi
centos_bin=
cleanup() {
    if [[ -n $centos_bin ]]; then rm -rf -- "$centos_bin"; fi
}
trap cleanup EXIT
for name in "${products[@]}"; do
    binaries=$CARGO_TARGET_DIR/release
    case $name in
        cli) cargo build --release --locked -p veriq ;;
        server)
            if [[ ${VERIQ_CENTOS_SERVER:-0} == 1 ]]; then
                centos_bin=$(mktemp -d)
                bash distribution/build-centos-server.sh "$centos_bin"
                binaries=$centos_bin
            else
                cargo build --release --locked -p veriq-server -p veriq-mcp -p veriq-agent \
                    -p veriq-supervisor -p veriq --features \
                    veriq-server/s3,veriq-server/mongodb,veriq-server/oracle --bins
            fi
            pnpm --filter @veriq/web build
            ;;
        runtime)
            cargo build --release --locked -p veriq-agent -p veriq-supervisor
            ;;
        desktop)
            cargo build --release --locked -p veriq-agent -p veriq-supervisor -p veriq
            pnpm --filter @veriq/desktop build:renderer
            cargo build --release --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
            ;;
    esac
    node distribution/release.mjs build --product "$name" --key "$key" --out "$out" \
        --bin "$binaries" --desktop "$CARGO_TARGET_DIR/release/veriq-desktop"
done
