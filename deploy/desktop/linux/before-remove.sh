#!/bin/sh
# Uninstall removes only the application files registered by the package manager and keeps configuration, device
# credentials, and reports by default; it refuses while product roles are still running. Secret retirement must be
# handled by the user through the existing explicit flow before uninstall, and deleting directories must not be
# misrepresented as media erasure.
set -eu
for veriq_name in veriq veriq_agent veriq_runner veriq_cli; do
    if pgrep -x "$veriq_name" >/dev/null 2>&1; then
        echo "VeriQ removal blocked: stop VeriQ processes first. User data is retained." >&2
        exit 1
    else
        veriq_status=$?
        if [ "$veriq_status" -ne 1 ]; then
            echo "VeriQ process status is unconfirmed; package operation refused." >&2
            exit 1
        fi
    fi
done
exit 0
