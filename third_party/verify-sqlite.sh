#!/usr/bin/env bash
# RUSTSEC-2026-0459. Preserve the SQLx 0.8 API and both upstream licenses.
# Remove this override once upstream supports a fixed binding on our toolchain.
set -euo pipefail
if [[ $# == 1 && $1 != /* ]]; then set -- "$PWD/$1"; fi
cd "$(dirname "$0")"
name=sqlx-sqlite-0.8.6
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
if [[ $# == 1 ]]; then
    cp "$1" "$scratch/package"
else
    curl -fsSL --retry 3 "https://static.crates.io/crates/sqlx-sqlite/$name.crate" -o "$scratch/package"
fi
echo "c2d12fe70b2c1b4401038055f90f151b78208de1f9f89a7dbfd41587a10c3eea  $scratch/package" | sha256sum --check
tar -xzf "$scratch/package" -C "$scratch" "$name"/{src,LICENSE-APACHE,LICENSE-MIT,Cargo.toml}
sed -i 's/^version = "0.30.1"/version = "=0.40.0"/' "$scratch/$name/Cargo.toml"
diff --no-dereference -ru "$scratch/$name" "$name"
