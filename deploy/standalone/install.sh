#!/usr/bin/env bash
# Install immutable files only. Supply the trusted public key separately from the archive.
set -euo pipefail
umask 027
[[ $# == 3 && $3 == /* ]] || { echo "usage: install.sh server.tar.gz public.pem /absolute/root" >&2; exit 2; }
archive=$(realpath "$1")
key=$(realpath "$2")
root=$3
[[ $(basename "$archive") =~ ^veriq-server-([0-9]+\.[0-9]+\.[0-9]+)-linux-x64.tar.gz$ ]] || exit 2
version=${BASH_REMATCH[1]}
mkdir -p "$root/releases"
test ! -e "$root/releases/$version"
node "$(dirname "$0")/../../distribution/release.mjs" verify --archive "$archive" --key "$key"
stage=$(mktemp -d "$root/releases/.incoming-XXXXXXXX")
tar -xzf "$archive" --no-same-owner -C "$stage"
test -x "$stage/bin/veriq-admin"
test -s "$stage/web/index.html"
test -s "$stage/manifest.json"
mv -T "$stage" "$root/releases/$version"
ln -s "releases/$version" "$root/.next-$version"
mv -Tf "$root/.next-$version" "$root/current"
