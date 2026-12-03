#!/bin/sh
# Package upgrades and rollbacks must first stop all of VeriQ's own roles; the script does not terminate processes
# with the same name or unknown processes, and does not modify desktop-global sandbox restrictions. The installation
# directory and user profiles are separate, and any failure preserves the original evidence for explicit recovery.
set -eu
for veriq_name in veriq veriq_agent veriq_runner veriq_cli; do
    if pgrep -x "$veriq_name" >/dev/null 2>&1; then
        echo "VeriQ package operation blocked: stop VeriQ processes first." >&2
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
