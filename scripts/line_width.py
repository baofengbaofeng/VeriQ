"""Count Chinese and full-width characters by editor display columns and check code and comments across the repository.

The check covers the complete repository, including generated files. It uses Unicode data from the current Python 3.12
standard library; combining marks and format characters occupy no columns, and Tab advances to the next four-column tab
stop. The tool reports only paths, line numbers, and display widths, never source text that may contain credentials;
formatter guidance cannot replace this hard check.
"""

import argparse
from pathlib import Path
import subprocess
import sys
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parent))
# Release entry points and acceptance both allow loading modules by file path, so register the script directory before
# importing the sibling inventory and avoid depending on the caller's current directory.
import source_inventory  # pylint: disable=wrong-import-position

MAX_COLUMNS = 120

SOURCE_EXTENSIONS = source_inventory.SOURCE_EXTENSIONS
SOURCE_NAMES = source_inventory.SOURCE_NAMES
SOURCE_PATHS = source_inventory.SOURCE_PATHS


def display_width(text: str) -> int:
    """Accumulate editor-visible columns per code point, with double-width CJK characters and four-column tabs."""
    columns = 0
    for character in text:
        if character == "\t":
            columns += 4 - columns % 4
        elif unicodedata.category(character) in {"Mn", "Me", "Cf"}:
            continue
        elif unicodedata.east_asian_width(character) in {"W", "F"}:
            columns += 2
        else:
            columns += 1
    return columns


def source_paths(root: Path) -> list[Path]:
    """Select programmable source from the real Git index and non-ignored new files, including generated source.

    Tracked source is preserved and dependency cache directories are not scanned.
    """
    return [entry["path"] for entry in source_inventory.inventory(root)]


def check_sources(root: Path) -> list[tuple[str, int, int]]:
    """Record every overlong physical line and its display width, applying the 120-column limit to code and comments.

    Import statements are also subject to the same hard limit.
    """
    violations = []
    for path in source_paths(root):
        text = (root / path).read_text(encoding="utf-8")
        for number, line in enumerate(text.split("\n"), 1):
            columns = display_width(line)
            if columns > MAX_COLUMNS:
                violations.append((path.as_posix(), number, columns))
    return violations


def main() -> None:
    """Default to the script's repository, allow an explicit fixture root, and fail on overage or errors.

    Read failures also produce a non-zero exit.
    """
    parser = argparse.ArgumentParser(description="Check the 120-column source display-width limit.")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    try:
        violations = check_sources(args.root.resolve())
    except (OSError, UnicodeError, subprocess.CalledProcessError):
        print("Source display-width check could not read the repository.", file=sys.stderr)
        raise SystemExit(2) from None
    for path, line, columns in violations:
        print(f"{path}:{line}: display width {columns} exceeds {MAX_COLUMNS} columns")
    if violations:
        print(f"Source display-width check failed: {len(violations)} overlong lines.")
        raise SystemExit(1)
    print("Source display-width check passed: all source lines are within 120 columns.")


if __name__ == "__main__":
    main()
