#!/usr/bin/env bash
# Run from the repository root with a Vite production build on both sides.
# Use the original directory created by tests/visual/baseline.sh. Keep the
# default-renderer checks separate and never overwrite either source inventory.
set -euo pipefail
base=${1:?Supply a built copy of the pinned original}
destination=${2:?Supply a fresh output directory}
[[ -f "$base/web/dist/index.html" && -f apps/web/dist/index.html && ! "$base" -ef . ]]
mkdir "$destination"
export VERIQ_VISUAL_SOFTWARE=1 VERIQ_VISUAL_DEVICE_JOURNEY=1
node tests/visual/capture.mjs web "$base" "$destination/original"
node tests/visual/capture.mjs web-all-control . "$destination/candidate"
node tests/visual/capture.mjs web-all-control . "$destination/repeat"
structures=("$destination/original"/*.txt)
[[ ${#structures[@]} == 52 ]]
for file in "${structures[@]}"; do
    baseline="tests/visual/web/baseline/${file##*/}"
    # Two historical structures captured intermediate states. Pin both the
    # intermediate and fully loaded original. The candidate must still match
    # every byte of the freshly built original, including both screenshots.
    case "${file##*/}" in
        root-en-light-1280-1x.txt)
            before=f43663df9421d1e1937419cca3d51170eee120f6c11839fcb0f62dd05bb679e3
            loaded=e9f2c5d1f39142e2af200e5662597b326625a7c2ab23102007efb8c93e9deb35 ;;
        ai-generation-analysis-en-light-1280-1x.txt)
            before=79c7287968dd7887f3a746670f2d4aa789386e4ac1222db77fe0bbebc5cc3ac2
            loaded=e4a10373978f627e9f9fead40aabd86049da4dd36904a26b696eb29b57311177 ;;
        *) cmp "$baseline" "$file"; continue ;;
    esac
    printf '%s  %s\n' "$before" "$baseline" "$loaded" "$file" | sha256sum --check
done
diff -qr "$destination/original" "$destination/candidate"
diff -qr "$destination/original" "$destination/repeat"
