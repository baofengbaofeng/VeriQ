#!/usr/bin/env bash
# Initialization only operates on an already installed isolated environment and explicitly external configuration:
# it first prepares the private artifact directory, then checks the migration head and invokes administrator
# creation. The database address is supplied through a protected environment or interactive input; the script prints
# no secrets and does not replace the existing configuration.
set -euo pipefail
umask 077
venv="${1:?Usage: bootstrap.sh /absolute/venv /absolute/config.json /absolute/artifact-root admin-email display-name}"
config="${2:?External configuration is required}"
artifact_root="${3:?Artifact directory is required}"
email="${4:?Administrator email is required}"
display_name="${5:?Administrator display name is required}"
for path in "$venv" "$config" "$artifact_root"; do
    case "$path" in
        /*) ;;
        *) echo "Bootstrap paths must be absolute" >&2; exit 2 ;;
    esac
done
if [[ -L "$artifact_root" ]]; then
    echo "Artifact root must not be a symbolic link" >&2
    exit 2
fi
mkdir -p -- "$artifact_root"
chmod 700 "$artifact_root"
export VERIQ_ARTIFACT_DIRECTORY="$artifact_root"
result=$("$venv/bin/python" -B -m veriq_server --config "$config" init --require-migrated)
echo "$result"
if [[ "$result" == "VeriQ already initialized." ]]; then
    exit 0
fi
"$venv/bin/python" -B -m veriq_server --config "$config" create-admin --email "$email" --display-name "$display_name"
echo "VeriQ bootstrap complete. Verify readiness before enabling traffic."
