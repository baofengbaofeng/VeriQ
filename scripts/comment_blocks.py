"""Adjust only real standalone block-comment delimiters and body prefixes while preserving strings and inline semantics.

JavaScript uses the repository's existing TypeScript comment bridge; native languages skip quoted and raw strings, and
generated sources must be updated through their generators. Existing comment auditing owns body length and semantic
quality; this tool does not add filler explanations and does not interpret format success as the whole quality gate
passing.
"""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any

import comment_syntax
from line_width import source_paths
import source_inventory

JAVASCRIPT = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
NATIVE = {".c", ".h", ".cc", ".hh", ".cxx", ".hxx", ".cpp", ".hpp", ".m", ".mm"}
STYLES = {".css", ".scss", ".less"}
UNSUPPORTED_BLOCK_LANGUAGES = {".go", ".rs", ".swift", ".tpl"}
PRAGMA = re.compile(
    r"^(?:[#!]?@?__PURE__|[#!]?@?__NO_SIDE_EFFECTS__|@type\b|@ts-|@vite-ignore\b|"
    r"eslint-|biome-ignore\b|prettier-ignore\b|[#@]\s*source(?:Mapping)?URL=)"
)


class UnsupportedBlockLanguage(ValueError):
    """Abort when an unadapted source language contains block-comment markers.

    Unscanned content is never reported as a zero-violation pass.
    """


def normalize_block(comment: str, indent: str = "", newline: str = "\n") -> str:
    """Preserve body indentation and blank paragraphs while moving delimiters to their own lines.

    A uniform star prefix is added to the body.
    """
    opening = comment[:3] if comment.startswith(("/**", "/*!")) else "/*"
    body = comment[len(opening) : -2]
    rows = body.split("\n")
    content = []
    for index, row in enumerate(rows):
        row = row.removesuffix("\r")
        if index:
            row = row.removeprefix(indent)
            if row.startswith(" *"):
                row = row[2:].removeprefix(" ")
            elif row.startswith("*"):
                row = row[1:].removeprefix(" ")
        else:
            row = row.removeprefix(" ")
        content.append(row.rstrip())
    while content and not content[0].strip():
        content.pop(0)
    while content and not content[-1].strip():
        content.pop()
    newline = "\r\n" if "\r\n" in comment else newline
    lines = [opening]
    lines.extend(indent + " *" + (" " + row if row else "") for row in content)
    if not content:
        lines.append(indent + " *")
    lines.append(indent + " */")
    return newline.join(lines)


def _quoted_end(text: str, index: int) -> int:
    """Skip a quoted token without recognizing block delimiters in its body."""
    quote = text[index]
    index += 1
    while index < len(text):
        if text[index] == "\\":
            index += 2
        elif text[index] == quote:
            index += 1
            break
        else:
            index += 1
    return index


def native_ranges(text: str, *, styles: bool = False) -> list[dict[str, Any]]:
    """Advance across quote and comment boundaries and skip comment samples inside strings.

    Real block-comment code point positions are retained.
    """
    result = []
    index = 0
    size = len(text)
    while index < size:
        if text.startswith("//", index) and not styles:
            ending = text.find("\n", index + 2)
            index = size if ending < 0 else ending + 1
            continue
        if text.startswith("/*", index):
            ending = text.find("*/", index + 2)
            if ending < 0:
                raise ValueError("Unterminated block comment")
            result.append({"offsetCodePoint": index, "limitCodePoint": ending + 2})
            index = ending + 2
            continue
        raw = re.match(r'R"([^ ()\\\t\r\n]{0,16})\(', text[index : index + 20])
        if raw:
            ending = text.find(")" + raw.group(1) + '"', index + len(raw.group(0)))
            if ending < 0:
                raise ValueError("Unterminated raw string")
            index = ending + len(raw.group(1)) + 2
            continue
        if text.startswith('"""', index):
            ending = index + 3
            while True:
                ending = text.find('"""', ending)
                if ending < 0:
                    raise ValueError("Unterminated text block")
                escapes = len(text[:ending]) - len(text[:ending].rstrip("\\"))
                if escapes % 2 == 0:
                    break
                ending += 3
            index = ending + 3
            continue
        if text[index] in {'"', "'", "`"}:
            index = _quoted_end(text, index)
            continue
        index += 1
    return result


def comment_ranges(
    root: Path, paths: list[Path], typescript: str | None = None
) -> dict[str, list[dict[str, Any]]]:
    """Return code point comment ranges for all supported source languages through official parser bridges.

    Script languages reuse the formal parser bridge and fail explicitly when it is unavailable instead of falsely
    reporting zero issues.
    """
    output: dict[str, list[dict[str, Any]]] = {}
    for path in paths:
        if path.suffix in UNSUPPORTED_BLOCK_LANGUAGES:
            with (root / path).open(encoding="utf-8", newline="") as source:
                if "/*" in source.read():
                    raise UnsupportedBlockLanguage(path.as_posix())
    javascript = [path.as_posix() for path in paths if path.suffix in JAVASCRIPT]
    if javascript:
        environment = os.environ.copy()
        if typescript:
            environment["VERIQ_TYPESCRIPT_PATH"] = str(Path(typescript).resolve())
        output.update(
            json.loads(
                subprocess.check_output(
                    ["node", str(Path(__file__).with_name("comment_ranges.mjs"))],
                    cwd=root,
                    input=json.dumps(javascript),
                    text=True,
                    env=environment,
                    stderr=subprocess.PIPE,
                )
            )
        )
    for path in paths:
        if path.suffix in source_inventory.RANGED_FILE_LANGUAGES:
            output[path.as_posix()] = [
                dict(span)
                for span in comment_syntax.comment_ranges(
                    (root / path).read_bytes(),
                    source_inventory.RANGED_FILE_LANGUAGES[path.suffix],
                    path.as_posix(),
                )
            ]
        elif path.suffix in NATIVE | STYLES:
            with (root / path).open(encoding="utf-8", newline="") as source:
                output[path.as_posix()] = native_ranges(source.read(), styles=path.suffix in STYLES)
    return output


def replacements(
    text: str, ranges: list[dict[str, Any]], *, preserve_crlf: bool = False
) -> list[tuple[int, int, str]]:
    """Accept only standalone block comments with no other code on their start or end line.

    Inline annotations and format directives are preserved so wrapping cannot trigger automatic semicolons or change
    tool directives.
    """
    changes = []
    for item in ranges:
        start, end = item["offsetCodePoint"], item["limitCodePoint"]
        comment = text[start:end]
        if not comment.startswith("/*"):
            continue
        line_start = text.rfind("\n", 0, start) + 1
        line_end = text.find("\n", end)
        line_end = len(text) if line_end < 0 else line_end
        indent = text[line_start:start]
        if indent.strip() or text[end:line_end].strip():
            continue
        opening = 3 if comment.startswith(("/**", "/*!")) else 2
        if PRAGMA.match(comment[opening:-2].strip()):
            continue
        newline = "\r\n" if preserve_crlf and text[line_end - 1 : line_end + 1] == "\r\n" else "\n"
        normalized = normalize_block(comment, indent, newline)
        if normalized != comment:
            changes.append((start, end, normalized))
    return changes


def inline_violations(text: str, ranges: list[dict[str, Any]]) -> list[int]:
    """Report real inline explanatory comments that need manual placement after preserving tool annotations.

    The check never silently ignores such comments and never inserts a newline that could change semantics.
    """
    violations = []
    for item in ranges:
        start, end = item["offsetCodePoint"], item["limitCodePoint"]
        comment = text[start:end]
        if not comment.startswith("/*"):
            continue
        opening = 3 if comment.startswith(("/**", "/*!")) else 2
        if PRAGMA.match(comment[opening:-2].strip()):
            continue
        line_start = text.rfind("\n", 0, start) + 1
        line_end = text.find("\n", end)
        line_end = len(text) if line_end < 0 else line_end
        if text[line_start:start].strip() or text[end:line_end].strip():
            violations.append(start)
    return violations


def select_paths(root: Path, scopes: list[str]) -> list[Path]:
    """Filter caller prefixes by the real Git scope while keeping generated sources in the check.

    Callers may specify file or directory prefixes, and old code is never excluded by guessing from a directory name.
    """
    prefixes = [Path(value).as_posix().rstrip("/") for value in scopes]
    return [
        path
        for path in source_paths(root)
        if not prefixes
        or any(
            path.as_posix() == prefix or path.as_posix().startswith(prefix + "/")
            for prefix in prefixes
        )
    ]


def _check_file(
    path: Path, name: str, spans: list[dict[str, Any]], *, fix: bool
) -> tuple[int, int]:
    """Report misplaced block comments or apply approved layout edits to a file."""
    violations = changed = 0
    with path.open(encoding="utf-8", newline="") as source:
        text = source.read()
    unsafe = inline_violations(text, spans)
    for start in unsafe:
        line = text.count("\n", 0, start) + 1
        print(f"{name}:{line}: inline explanatory block comment requires manual placement")
    violations += len(unsafe)
    edits = replacements(text, spans, preserve_crlf=path.suffix == ".sql")
    if fix and ".generated." not in path.name:
        for start, end, replacement in sorted(edits, reverse=True):
            text = text[:start] + replacement + text[end:]
        if edits:
            with path.open("w", encoding="utf-8", newline="") as source:
                source.write(text)
            changed += 1
    else:
        for start, _, _ in edits:
            line = text.count("\n", 0, start) + 1
            print(f"{name}:{line}: block-comment delimiters and body require separate lines")
        violations += len(edits)
    return violations, changed


def main() -> None:
    """Report actual format positions and reject violations with a non-zero exit by default.

    Explicit fix writes only ordinary source and preserves generator ownership and body quality gates.
    """
    parser = argparse.ArgumentParser(description="Check source block-comment layout.")
    parser.add_argument(
        "scopes",
        nargs="*",
        help="Optional repository-relative file or directory scopes.",
    )
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--typescript", help="Optional installed TypeScript library module path.")
    parser.add_argument(
        "--fix",
        action="store_true",
        help="Format ordinary source; generated files remain read-only.",
    )
    args = parser.parse_args()
    try:
        root = args.root.resolve()
        paths = select_paths(root, args.scopes)
        ranges = comment_ranges(root, paths, args.typescript)
        violations = 0
        changed = 0
        for name, spans in ranges.items():
            path = root / name
            if path.suffix == ".html":
                # All HTML range extraction and validation is complete here; block layout handles only languages with
                # formal slash delimiters.
                continue
            failures, formatted = _check_file(path, name, spans, fix=args.fix)
            violations += failures
            changed += formatted
        print(
            f"Block-comment layout: {len(paths)} source files, {violations} violations, {changed} files formatted."
        )
        raise SystemExit(1 if violations else 0)
    except UnsupportedBlockLanguage as error:
        print(
            f"{error}: unsupported source language requires a block-comment parser.",
            file=sys.stderr,
        )
        raise SystemExit(2) from None
    except comment_syntax.CommentSyntaxError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2) from None
    except (OSError, ValueError, UnicodeError, subprocess.CalledProcessError):
        print(
            "Block-comment check could not parse the source repository.",
            file=sys.stderr,
        )
        raise SystemExit(2) from None


if __name__ == "__main__":
    main()
