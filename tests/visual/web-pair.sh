#!/usr/bin/env bash
# Check repeatability of the current Web build without writing snapshots into the source tree.
set -euo pipefail
destination=${1:?Supply a new capture directory}
[[ $# == 1 && -f apps/web/dist/index.html ]]
mkdir -- "$destination"
export VERIQ_VISUAL_SOFTWARE=1
node tests/visual/capture.mjs web . "$destination/first"
node tests/visual/capture.mjs web . "$destination/repeat"
node tests/visual/compare.mjs web "$destination/repeat" "$destination/first"
