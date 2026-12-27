#!/usr/bin/env bash
# Run as the dedicated service account. Standard input carries a one-use enrollment grant.
set -euo pipefail
umask 077
[[ $# == 2 && $EUID != 0 && ! -t 0 ]] || \
    { echo "Run as the Agent user with SERVER_URL NODE_NAME and a grant on stdin" >&2; exit 2; }
root=$(cd "$(dirname "$0")/../.." && pwd -P)
export VERIQ_SERVER="$1"
export VERIQ_PROFILE="${VERIQ_PROFILE:-/var/lib/veriq/agent/server-node}"
export VERIQ_TOKEN_FILE="$VERIQ_PROFILE/device.token"
[[ $VERIQ_PROFILE == /* && ! -L $VERIQ_PROFILE && ! -e $VERIQ_TOKEN_FILE ]] || exit 2
mkdir -p -m 700 "$VERIQ_PROFILE"
[[ -O $VERIQ_PROFILE && $(stat -c %a "$VERIQ_PROFILE") == 700 ]] || exit 2
exec "$root/bin/veriq" enroll --name "$2" --server-node --share-with-workspace
