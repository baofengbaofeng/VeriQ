#!/usr/bin/env bash
# Linux LOG04. Build the desktop renderer first. Use a virtual display and a private D-Bus session.
set -euo pipefail
cd "$(dirname "$0")/../../.."
test -f apps/desktop/out/tauri/index.html
manifest=apps/desktop/src-tauri/Cargo.toml
probe=$(
    cargo test --manifest-path "$manifest" --locked --features log-probe --no-run \
        --message-format=json-render-diagnostics "$@" |
    node --input-type=module -e '
        import {createInterface} from "node:readline";
        for await (const line of createInterface({input:process.stdin})) {
            const item=JSON.parse(line);
            if(item.profile?.test && item.target?.name==="veriq-desktop" && item.executable) {
                console.log(item.executable);
            }
        }'
)
test -x "$probe"
dbus-run-session -- node tests/contracts/logging/native.mjs "$probe"
dbus-run-session -- node tests/integration/desktop/drafts.mjs "$probe"

if [[ -n ${VERIQ_TEST_AGENT_DIR:-} ]]; then
    CARGO_TARGET_DIR="$VERIQ_TEST_AGENT_DIR" dbus-run-session -- node tests/integration/desktop/enrollment.mjs "$probe"
    VERIQ_REATTACH_HOST_TEST="$probe" CARGO_TARGET_DIR="$VERIQ_TEST_AGENT_DIR" dbus-run-session -- \
        node --test tests/integration/runtime/agent.test.mjs
    VERIQ_REPORT_HOST_TEST="$probe" CARGO_TARGET_DIR="$VERIQ_TEST_AGENT_DIR" dbus-run-session -- \
        node --test tests/integration/runtime/native-agent.test.mjs
fi
