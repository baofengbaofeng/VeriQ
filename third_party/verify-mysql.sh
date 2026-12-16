#!/usr/bin/env bash
# RUSTSEC-2023-0071. Backport SQLx 0.9.1's RSA 0.10 calls without changing
# SQLx's wire protocol or Rust 1.93 compatibility. Keep both upstream licenses.
set -euo pipefail
if [[ $# == 1 && $1 != /* ]]; then set -- "$PWD/$1"; fi
cd "$(dirname "$0")"
name=sqlx-mysql-0.8.6
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
if [[ $# == 1 ]]; then
    cp "$1" "$scratch/package"
else
    curl -fsSL --retry 3 "https://static.crates.io/crates/sqlx-mysql/$name.crate" -o "$scratch/package"
fi
echo "aa003f0038df784eb8fecbbac13affe3da23b45194bd57dba231c8f48199c526  $scratch/package" | sha256sum --check
tar -xzf "$scratch/package" -C "$scratch" "$name"/{src,LICENSE-APACHE,LICENSE-MIT,Cargo.toml}
# Normalize the trailing spaces on the upstream test helper only.
sed -i '155s/ *$//' "$scratch/$name/src/testing/mod.rs"
patch -d "$scratch/$name" --batch --forward --fuzz=0 -p1 < "$name.patch"
diff --no-dereference -ru "$scratch/$name" "$name"
