#!/usr/bin/env bash
# Run from the repository root with a Vite production build on both sides.
# Use the original directory created by tests/visual/baseline.sh. Keep the
# default-renderer checks separate and never overwrite either source inventory.
set -euo pipefail
base=${1:?Supply a built copy of the pinned original}
destination=${2:?Supply a fresh output directory}
[[ -f "$base/web/dist/index.html" && -f web/dist/index.html && ! "$base" -ef . ]]
mkdir "$destination"
export VERIQ_VISUAL_SOFTWARE=1 VERIQ_VISUAL_DEVICE_JOURNEY=1
node tests/visual/capture.mjs web-reference "$base" "$destination/original"
node tests/visual/capture.mjs web-control . "$destination/candidate"
node tests/visual/capture.mjs web-control . "$destination/repeat"
structures=("$destination/original"/*.txt)
[[ ${#structures[@]} == 14 ]]
for file in "${structures[@]}"; do
    cmp "tests/visual/web/baseline/${file##*/}" "$file"
done
diff -qr "$destination/original" "$destination/candidate"
diff -qr "$destination/original" "$destination/repeat"
