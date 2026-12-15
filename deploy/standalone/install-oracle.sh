#!/usr/bin/env bash
# Offline installation only. Supply the vendor's original Linux x86-64 ZIP
# separately under its own license. No vendor files are redistributed by VeriQ.
# https://download.oracle.com/otn_software/linux/instantclient/2326200/instantclient-basiclite-linux.x64-23.26.2.0.0.zip
set -euo pipefail
umask 077
archive=${1:?Original Oracle Instant Client Basic Light 23.26.2.0.0 ZIP}
dest=${2:?Absolute path for the new client directory outside the server release}
[[ $(uname -sm) == 'Linux x86_64' && $dest == /* && $dest != *:* && ! -e $dest && ! -L $dest ]]
tmp=$(mktemp -d -- "$(dirname "$dest")/.veriq-oci.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
cp -- "$archive" "$tmp/client.zip"
digest=c5e97765e633ad02597b8274c35efe5c10bd249a3285e34ee58fa7b318243225
[[ $(sha256sum < "$tmp/client.zip" | cut -d' ' -f1) == "$digest" ]] || {
    echo 'Unexpected Oracle client archive digest' >&2
    exit 1
}
unzip -qq "$tmp/client.zip" -d "$tmp"
client="$tmp/instantclient_23_26"
[[ -f "$client/BASIC_LITE_LICENSE" && -f "$client/libclntsh.so" ]]
# Fail if the host lacks the native dependencies (including libaio.so.1).
LD_LIBRARY_PATH="$client${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$client/genezi" -v > "$tmp/version"
grep -F '23.26.2.0.0' "$tmp/version" >/dev/null
chmod 700 "$client"
mv -nT -- "$client" "$dest"
[[ ! -e $client ]]
printf 'Verified Oracle client 23.26.2.0.0 installed. Set VERIQ_ORACLE_CLIENT=%s for the API role.\n' "$dest"
