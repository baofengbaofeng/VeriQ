#!/usr/bin/env bash
# Install one launch agent in the logged-in user's GUI domain.
set -euo pipefail
umask 077
[[ $(uname -s) == Darwin && $UID -ne 0 ]]
domain="gui/$UID"
name=com.veriq.agent
file="$HOME/Library/LaunchAgents/$name.plist"
script_dir=$(cd "$(dirname "$0")" && pwd -P)
case ${1:-} in
  install)
    root=${2:?absolute installation root required}
    agent="$root/current/bin/veriq-agent"
    [[ "$root" == /* && -x "$agent" && ! -e "$file" && ! -L "$file" ]]
    [[ ${VERIQ_PROFILE:?} == /* && -d "$VERIQ_PROFILE" && ${VERIQ_SERVER:?} =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$ ]]
    for value in "${VERIQ_WORKSPACE:?}" "${VERIQ_DEVICE:?}"; do
      [[ "$value" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]
    done
    export VERIQ_CREDENTIAL_TARGET="VeriQ/$VERIQ_DEVICE"
    mkdir -p "$(dirname "$file")"
    temp=$(mktemp "$file.XXXXXXXX")
    trap 'rm -f "$temp"' EXIT
    cat "$script_dir/$name.plist" >"$temp"
    plutil -replace ProgramArguments.0 -string "$agent" "$temp"
    for key in VERIQ_PROFILE VERIQ_SERVER VERIQ_DEVICE VERIQ_WORKSPACE VERIQ_USER VERIQ_CREDENTIAL_TARGET; do
      [[ -n ${!key} ]]
      plutil -insert "EnvironmentVariables.$key" -string "${!key}" "$temp"
    done
    plutil -lint "$temp"
    ln "$temp" "$file"
    if ! launchctl bootstrap "$domain" "$file"; then
        unlink "$file"
        exit 1
    fi
    ;;
  uninstall)
    [[ -f "$file" && ! -L "$file" && $(plutil -extract Label raw "$file") == "$name" ]]
    # Do not unload the agent while there is work to drain.
    if launchctl print "$domain/$name" 2>/dev/null | grep -E '^[[:space:]]*pid = ' >/dev/null; then
      echo 'Stop the Agent through VeriQ after draining tasks.' >&2
      exit 1
    fi
    launchctl bootout "$domain" "$file"
    unlink "$file"
    ;;
  *) echo 'manage.sh install ABSOLUTE_ROOT | uninstall' >&2; exit 2 ;;
esac
