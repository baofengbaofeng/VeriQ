#!/usr/bin/env bash
# Build from the two frozen workspaces. Package signing is a separate operation.
set -euo pipefail
cd "$(dirname "$0")"
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=6144}"
pnpm install --frozen-lockfile --ignore-scripts
pnpm check:boundaries
cargo build --release --locked --workspace --features veriq-server/s3,veriq-server/mongodb,veriq-server/oracle
pnpm --filter @veriq/web build
pnpm --filter @veriq/desktop build:tauri
