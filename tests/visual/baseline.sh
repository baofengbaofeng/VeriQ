#!/usr/bin/env bash
# Run at the repository root on Linux with Chromium, fontconfig, X11, D-Bus and GNOME Keyring.
# Supply VERIQ_TEST_ELECTRON for an existing Electron 45.3.1 executable.
# A fresh archive keeps candidate changes out of the original and never overwrites the goldens.
set -euo pipefail
ref=49dd5d4b2da6aa91d94f5a3c6a580e3c34ea5e1d
destination=${1:?Supply a new capture directory}
mkdir "$destination"
source_tree="$destination/original"
mkdir "$source_tree"
git archive "$ref" | tar -x -C "$source_tree"
(
    cd "$source_tree"
    if [[ -n ${VERIQ_TEST_ELECTRON:-} ]]; then
        pnpm install --frozen-lockfile --ignore-scripts
    else
        pnpm install --frozen-lockfile
    fi
    pnpm --filter @veriq/web exec vite build
    pnpm --filter @veriq/web exec vite build --config vite.desktop.config.ts
    pnpm --filter @veriq/desktop exec electron-vite build --mode source-workbench
)
node tests/visual/capture.mjs web "$source_tree" "$destination/web"
VERIQ_DESKTOP_EVIDENCE="$destination" python3 "$source_tree/tests/e2e/desktop/cookie_session.py" \
    node tests/visual/capture.mjs desktop "$source_tree" "$destination/desktop"
result=0
for target in web desktop; do
    node tests/visual/compare.mjs "$target" "$destination/$target" || result=1
done
exit "$result"
