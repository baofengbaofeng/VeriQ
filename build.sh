#!/usr/bin/env bash
# The release entry point only locates the current source root and hands off to the frozen Python environment; all
# arguments are forwarded to the builder intact. It installs no tools into the user's HOME and never runs unverified
# cleanup commands through shell-concatenated dynamic paths.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
exec uv run --project srv --frozen --all-groups python scripts/build_release.py "$@"
