#!/usr/bin/env bash
# Use independent processes and keep generated screenshots outside the source tree.
set -euo pipefail
target=${1:?Supply web or panel}
destination=${2:?Supply a fresh output directory}
[[ $# == 2 ]]
case "$target" in
    web) test -f apps/web/dist/index.html ;;
    panel) test -f apps/desktop/out/tauri/index.html ;;
    *) echo 'Expected web or panel' >&2; exit 2 ;;
esac
mkdir -- "$destination"
export VERIQ_VISUAL_SOFTWARE=1
node tests/visual/capture.mjs "$target" . "$destination/first"
node tests/visual/capture.mjs "$target" . "$destination/repeat"
node tests/visual/compare.mjs "$target" "$destination/repeat" "$destination/first"
