#!/usr/bin/env bash
# The offline installation entry point creates a Python 3.12 virtual environment only in a new directory explicitly
# specified by the operator, and installs dependencies from the wheelhouse of the verified release directory.
# Existing environments are refused rather than overwritten; external configuration, databases, and artifacts are not
# modified by the installer.
set -euo pipefail
release_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
target="${1:?Usage: install.sh /absolute/new/venv}"
case "$target" in
    /*) ;;
    *) echo "Installation target must be absolute" >&2; exit 2 ;;
esac
if [[ -e "$target" ]]; then
    echo "Installation target already exists" >&2
    exit 1
fi
cd -- "$release_dir"
sha256sum --check sha256sums
python3.12 -I -B deploy/release_admission.py "$release_dir"
python3.12 -m venv "$target"
"$target/bin/python" -m pip install --no-index --only-binary=:all: \
    --find-links "$release_dir/wheelhouse" "$release_dir"/veriq_server-*.whl
"$target/bin/python" -I -B -c 'import MySQLdb; print(MySQLdb.get_client_info())'
echo "VeriQ installed. Initialize external configuration before starting."
