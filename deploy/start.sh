#!/usr/bin/env bash
# The start script accepts only an already installed virtual environment and an explicitly external configuration path,
# using exec to preserve the production process's signal and exit semantics; it never automatically migrates the
# database on each instance start, nor writes runtime data back into the Python installation directory.
set -euo pipefail
venv="${1:?Usage: start.sh /absolute/venv /absolute/config.json [serve|serve-mcp]}"
config="${2:?External configuration is required}"
mode="${3:-serve}"
case "$mode" in
    serve|serve-mcp) ;;
    *) echo "Invalid VeriQ start mode" >&2; exit 2 ;;
esac
exec "$venv/bin/python" -B -m veriq_server --config "$config" "$mode"
