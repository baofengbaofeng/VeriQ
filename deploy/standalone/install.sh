#!/usr/bin/env bash
# Preserve the three-argument offline installer. The verified snapshot is the
# only tree that can become current. Database and storage live outside releases/.
set -euo pipefail
umask 027
manager="$(dirname "$0")/../../distribution/release.mjs"
op=install
case ${1:-} in
    --upgrade) op=upgrade; shift ;;
    --uninstall)
        [[ $# == 2 && $2 == /* ]] || { echo "usage: install.sh --uninstall /absolute/root" >&2; exit 2; }
        exec node "$manager" uninstall --product server --root "$2" ;;
esac
[[ $# == 3 && $3 == /* ]] || \
    { echo "usage: install.sh [--upgrade] server.tar.gz public.pem /absolute/root" >&2; exit 2; }
exec node "$manager" "$op" --archive "$1" --key "$2" --product server --root "$3"
