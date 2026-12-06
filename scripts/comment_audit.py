"""Compute the non-empty comment and docstring ratio and check first-line length and non-English scripts.

Automated results prove only mechanically verifiable conditions; symbol responsibility and explanatory quality still
require independent code review. The gate excludes only explicitly generated contract files, dependencies, and private
evidence, not tests or old code. Python uses tokenize and AST, while TypeScript uses official parser ranges. Missing
parsing tools or unparsable source fail directly instead of producing a false zero-issue result.
"""

import argparse
import ast
from collections.abc import Sequence
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tokenize
from typing import Any, Literal, NamedTuple, NotRequired

sys.path.insert(0, str(Path(__file__).resolve().parent))
# Release entry points and acceptance both allow loading modules by file path, so register the script directory before
# importing the sibling inventory and avoid depending on the caller's current directory.
import comment_syntax  # pylint: disable=wrong-import-position
import source_inventory  # pylint: disable=wrong-import-position

GENERATED = source_inventory.GENERATED
_TYPESCRIPT_TERMINATORS = "\r\n\u2028\u2029"
_TYPESCRIPT_ROWS = re.compile(r"\r\n|[" + _TYPESCRIPT_TERMINATORS + "]")
_ADAPTER_TERMINATORS = _TYPESCRIPT_TERMINATORS + "\v\f\x1c\x1d\x1e\x85"
_PYTHON_LAYOUT = {
    tokenize.NL,
    tokenize.NEWLINE,
    tokenize.INDENT,
    tokenize.DEDENT,
    tokenize.ENDMARKER,
}
_PYTHON_TYPE_IGNORE_MARKERS = {
    "[no-any-return]": "# type: ignore[no-any-return]",
    "[arg-type]": "# type: ignore[arg-type]",
}


class _CommentBlock(NamedTuple):
    """
    Record a syntax range's start line and raw body lines, preserving blank-line offsets.

    Line-comment markers limit merging to adjacent comments of the same type.
    """

    start: int
    end: int
    body: list[str]
    is_line: bool


class _CommentRange(comment_syntax.CommentTextRange):
    """
    Record raw code point positions and line numbers from the TypeScript bridge.

    Only syntax-confirmed fixed tool markers carry a known code role.
    """

    codeDirective: NotRequired[Literal["vite-ignore"]]


type _SourceCommentRange = _CommentRange | comment_syntax.CommentRange


def _nonempty_rows(rows: list[str]) -> set[int]:
    """
    Return non-empty line numbers so code masking and tokenization share one coordinate system.

    Physical lines are already split by the calling language, and purely whitespace lines are excluded.
    """
    return {number for number, row in enumerate(rows, 1) if row.strip()}


def _python_position(rows: list[str], line: int, byte_column: int) -> tuple[int, int]:
    """
    Convert an AST UTF-8 byte offset to the tokenizer's code point column for accurate code exclusion.

    Real code before or after Chinese or supplementary characters remains outside the range.
    """
    return line, len(rows[line - 1].encode("utf-8")[:byte_column].decode("utf-8"))


def _python_docstrings(text: str, rows: list[str]) -> dict[tuple[int, int], tuple[int, int]]:
    """
    Confirm first-expression docstrings for four AST host kinds and save exact span coordinates.

    The coordinates include outer parentheses, and ordinary triple-quoted literals remain code.
    """
    spans = {}
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if ast.get_docstring(node, clean=False) is None:
                continue
            statement = node.body[0]
            assert statement.end_lineno is not None and statement.end_col_offset is not None
            start = _python_position(rows, statement.lineno, statement.col_offset)
            spans[start] = _python_position(rows, statement.end_lineno, statement.end_col_offset)
    return spans


def _add_docstring_body(rows: list[str], offset: int, spelling: str) -> None:
    """
    Remove prefixes and quotes using the tokenizer's real spelling and preserve escape-character positions.

    Adjacent pieces are joined by physical line.
    """
    literal = spelling.lstrip("rRuU")
    width = 3 if literal.startswith(('"""', "'''")) else 1
    for number, row in enumerate(literal[width:-width].split("\n"), offset):
        rows[number] += row


def _python_type_ignore_tags(text: str) -> dict[int, str]:
    """
    Extract known single-code tags from auxiliary type comments without discarding ordinary source accounting.

    If parsing rejects a type comment, the whole source still uses ordinary explanation counting.
    """
    try:
        tree = ast.parse(text, type_comments=True)
    except SyntaxError:
        return {}
    return {
        item.lineno: item.tag
        for item in tree.type_ignores
        if isinstance(item, ast.TypeIgnore) and item.tag in _PYTHON_TYPE_IGNORE_MARKERS
    }


def _python_source(text: str) -> tuple[list[_CommentBlock], set[int]]:
    """
    Subtract complete docstring spans from code while preserving hash comments and same-line code.

    Hash explanations inside the span are still extracted separately, and real same-line code around docstrings is
    retained. Only same-line name, number, or string tokens already counted as code may carry a fixed type-check
    marker confirmed by auxiliary syntax.
    """
    source = io.StringIO(text, newline=None)
    text = source.getvalue()
    rows = text.split("\n")
    spans = _python_docstrings(text, rows)
    tags = _python_type_ignore_tags(text)
    blocks: list[_CommentBlock] = []
    code: set[int] = set()
    host_line = 0
    doc_end = (0, 0)
    doc_start = 0
    doc_body: list[str] = []
    for token in tokenize.generate_tokens(source.readline):
        start, end = token.start, token.end
        if token.type == tokenize.COMMENT:
            if start[0] == host_line and token.string == _PYTHON_TYPE_IGNORE_MARKERS.get(
                tags.get(start[0], "")
            ):
                continue
            blocks.append(_CommentBlock(start[0], end[0], [token.string[1:]], True))
        elif token.type not in _PYTHON_LAYOUT:
            span = spans.pop(start, None)
            if span is not None:
                doc_start, doc_end = start[0], span
                doc_body = [""] * (doc_end[0] - doc_start + 1)
                blocks.append(_CommentBlock(doc_start, doc_end[0], doc_body, False))
            if end <= doc_end:
                if token.type == tokenize.STRING:
                    _add_docstring_body(doc_body, start[0] - doc_start, token.string)
            elif token.exact_type != tokenize.SEMI or start[0] != doc_end[0]:
                code.update(range(start[0], end[0] + 1))
                if start[0] == end[0] and token.type in (
                    tokenize.NAME,
                    tokenize.NUMBER,
                    tokenize.STRING,
                ):
                    host_line = start[0]
    if spans:
        raise ValueError("Python docstring token starts do not match AST positions")
    return blocks, code & _nonempty_rows(rows)


def _typescript_body(raw: str) -> list[str]:
    """
    Remove only the syntax markers from line and block comments while preserving real body punctuation.

    Line comments lose only the double slash; block comments remove edge markers and continuation decorative stars
    according to compiler newlines.
    """
    if raw.startswith("//"):
        return [raw[2:]]
    opening = 3 if raw.startswith(("/**", "/*!")) and len(raw) > 4 else 2
    first, *rest = _TYPESCRIPT_ROWS.split(raw[opening:-2])
    return [first, *(row.lstrip().removeprefix("*") for row in rest)]


def _typescript_source(
    text: str, spans: Sequence[_SourceCommentRange]
) -> tuple[list[_CommentBlock], set[int]]:
    """
    Mask ordinary explanations by raw code point ranges and count code with compiler newlines.

    Confirmed fixed markers keep their original text and do not participate in body checks. Ranges with unknown or
    missing roles remain ordinary explanations, and a fixed marker and explanation on the same line can contribute
    separately to code and comment counts.
    """
    ordinary_spans = [item for item in spans if item.get("codeDirective") != "vite-ignore"]
    blocks = [
        _CommentBlock(
            item["start"],
            item["end"],
            _typescript_body(item["text"]),
            item["text"].startswith("//"),
        )
        for item in sorted(ordinary_spans, key=lambda item: item["offsetCodePoint"])
    ]
    residual = _masked_source(text, ordinary_spans, _TYPESCRIPT_TERMINATORS)
    return blocks, _nonempty_rows(_TYPESCRIPT_ROWS.split(residual))


def _legacy_comments(blocks: list[_CommentBlock]) -> tuple[int, list[tuple[int, str]]]:
    """
    Count each physical line's effective body once and share first-line checks for adjacent line comments.

    Docstrings and star blocks each keep their own start position and first line.
    """
    comments: set[int] = set()
    checks: list[tuple[int, str]] = []
    previous_end = 0
    previous_is_line = False
    for block in sorted(blocks, key=lambda item: (item.start, item.end)):
        body = [row.strip() for row in block.body]
        comments.update(block.start + offset for offset, row in enumerate(body) if row)
        first = next(filter(None, body), "")
        if block.is_line and previous_is_line and block.start == previous_end + 1:
            origin, previous_first = checks[-1]
            checks[-1] = (origin, previous_first or first)
        else:
            checks.append((block.start, first))
        previous_end = block.end
        previous_is_line = block.is_line
    return len(comments), checks


def _is_shell(name: str) -> bool:
    """Select hash-body rules only for registered script suffixes and exact installation paths.

    Ordinary hashes in TypeScript or style bodies are not mistaken for delimiters.
    """
    return Path(name).suffix == ".sh" or name in source_inventory.SOURCE_PATHS


def _comment_body(name: str, raw: str) -> str:
    """Strip only the owning language's actual comment delimiters while preserving literal markers in scripts.

    Stylesheet adaptation keeps the existing stripping order.
    """
    if Path(name).suffix in {".java", ".sql"}:
        if raw.startswith("/*"):
            return _block_comment_body(raw)
        return raw[1:] if raw.startswith("#") else raw[2:]
    if Path(name).suffix == ".html":
        return raw[4:-3]
    if Path(name).suffix == ".ps1":
        return raw[2:-2] if raw.startswith("<#") else raw[1:]
    if _is_shell(name):
        return raw.removeprefix("#").lstrip()
    return raw.removeprefix("//").removeprefix("/*").removesuffix("*/").lstrip("* ")


def _block_comment_body(raw: str) -> str:
    """Remove verified slash-star boundaries and line decoration while preserving physical breaks.

    Other literal markers from the original body remain intact.
    """
    opening = 3 if raw.startswith(("/**", "/*!")) and len(raw) > 4 else 2
    rows = raw[opening:-2].splitlines()
    return "\n".join(
        row.lstrip().removeprefix("*").lstrip() if index else row.lstrip()
        for index, row in enumerate(rows)
    )


def _first_comment_line(name: str, content: str) -> str:
    """Skip blank separators for the first line while preserving literal stars in scripts.

    Block-comment continuation lines still use the existing star-prefix stripping and Unicode length contract.
    """
    if Path(name).suffix in {".java", ".html", ".ps1", ".sql"}:
        return next((line.strip() for line in content.splitlines() if line.strip()), "")
    return next(
        (
            line.strip() if _is_shell(name) else line.strip().lstrip("* ")
            for line in content.splitlines()
            if line.strip().strip("* ")
        ),
        "",
    )


def _read_source(root: Path, name: str, ranges: dict[str, Sequence[_SourceCommentRange]]) -> str:
    """Preserve original newlines when reading source and install validated ranges for added languages.

    Byte positioning and later code point masking therefore use the same untransformed text.
    """
    suffix = Path(name).suffix
    language = source_inventory.RANGED_FILE_LANGUAGES.get(suffix)
    if language is not None or _is_shell(name):
        raw = (root / name).read_bytes()
        ranges[name] = comment_syntax.comment_ranges(raw, language or "shell", name)
        return raw.decode("utf-8")
    with (root / name).open(encoding="utf-8", newline="") as source:
        return source.read()


def _comment_lines(name: str, start: int, content: str) -> set[int]:
    """Compute coverage from the real body using each existing adapter's physical line splits.

    Structured bodies are distinguished from the blank-separator decisions used by stylesheets and scripts.
    """
    if Path(name).suffix in {".java", ".html", ".ps1", ".sql"}:
        return {start + offset for offset, line in enumerate(content.splitlines()) if line.strip()}
    return {
        start + offset
        for offset, line in enumerate(content.splitlines())
        if line.strip().strip("#/*\"' ")
    }


def _masked_source(text: str, spans: Sequence[_SourceCommentRange], terminators: str) -> str:
    """
    Mask syntax-range text with spaces while preserving line terminators so offsets cannot swallow code.

    Keeping the owning language's line terminators prevents a blank comment line from shifting later code.
    """
    residual = list(text)
    for item in spans:
        for offset in range(item["offsetCodePoint"], item["limitCodePoint"]):
            if residual[offset] not in terminators:
                residual[offset] = " "
    return "".join(residual)


def _adapted_counts(
    name: str, text: str, spans: Sequence[_SourceCommentRange]
) -> tuple[int, int, list[tuple[int, str]]]:
    """
    Preserve stylesheet, script, Java, and HTML body and line conventions through the original adapters.

    Existing block merging and quality positions keep using the original adaptation path.
    """
    blocks = [(item["start"], item["end"], _comment_body(name, item["text"])) for item in spans]
    merged: list[tuple[int, int, str]] = []
    comments: set[int] = set()
    for start, end, content in sorted(blocks):
        if merged and start == merged[-1][1] + 1 and start == end and Path(name).suffix != ".html":
            previous = merged.pop()
            merged.append((previous[0], end, previous[2] + "\n" + content))
        else:
            merged.append((start, end, content))
        comments.update(_comment_lines(name, start, content))
    residual = _masked_source(text, spans, _ADAPTER_TERMINATORS)
    code = _nonempty_rows(residual.splitlines()) & _nonempty_rows(text.splitlines())
    checks = [(start, _first_comment_line(name, content)) for start, _, content in merged]
    return len(comments), len(code), checks


def _file_counts(
    name: str, text: str, ranges: dict[str, Sequence[_SourceCommentRange]]
) -> tuple[int, int, list[tuple[int, str]]]:
    """
    Choose coordinates and body adaptation by language, then report comment lines, code lines, and checks.

    The report receives effective comment line counts, code line counts, and independent first-line items.
    """
    suffix = Path(name).suffix
    if suffix in source_inventory.PYTHON_EXTENSIONS:
        blocks, code = _python_source(text)
    elif suffix in source_inventory.TYPESCRIPT_EXTENSIONS:
        blocks, code = _typescript_source(text, ranges[name])
    else:
        return _adapted_counts(name, text, ranges[name])
    comments, checks = _legacy_comments(blocks)
    return comments, len(code), checks


def _javascript_ranges(root: Path, selected: list[str]) -> dict[str, Sequence[_SourceCommentRange]]:
    """Query the JavaScript parser only for source files it owns."""
    js = [name for name in selected if Path(name).suffix in source_inventory.TYPESCRIPT_EXTENSIONS]
    ranges: dict[str, Sequence[_SourceCommentRange]] = (
        json.loads(
            subprocess.check_output(
                ["node", "scripts/comment_ranges.mjs"],
                cwd=root,
                input=json.dumps(js),
                text=True,
            )
        )
        if js
        else {}
    )
    return ranges


def _count_files(
    root: Path,
    selected: list[str],
    ranges: dict[str, Sequence[_SourceCommentRange]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Count code and comment lines and report invalid first lines per file."""
    rows: list[dict[str, Any]] = []
    violations: list[dict[str, Any]] = []
    for name in selected:
        text = _read_source(root, name, ranges)
        comments, code, checks = _file_counts(name, text, ranges)
        for start, first in checks:
            if not 40 <= len(first) <= 120:
                reason = "English comment first line must contain 40 to 120 characters"
            elif re.search(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]", first):
                reason = "English comment first line must not contain non-English scripts"
            elif not re.search(r"[A-Za-z]", first):
                reason = "English comment first line must contain English text"
            else:
                continue
            violations.append({"path": name, "line": start, "reason": reason})
        rows.append({"path": name, "commentLines": comments, "codeLines": code})
    return rows, violations


def audit(root: Path) -> dict[str, Any]:
    """Audit Git-recorded and non-ignored source, counting comments and code sharing a line separately.

    Consecutive line comments merge into one block for first-line checking, and docstrings accept only module, class,
    and function descriptions confirmed by the AST. Blank lines do not enter the numerator, and a standalone comment
    delimiter does not create an effective explanation. Large string constants are not treated as docstrings to inflate
    the ratio. Automated checks cannot judge whether content is padded, and the report explicitly retains human review
    responsibility. Each file keeps its counts so T22 can remediate actual symbols.
    """
    entries = [
        entry
        for entry in source_inventory.inventory(root)
        if not entry["generated"] and not entry["path"].as_posix().startswith(".superpowers/")
    ]
    unsupported = [
        {
            "path": entry["path"].as_posix(),
            "language": entry["language"],
            "reason": entry["unsupportedReason"],
        }
        for entry in entries
        if entry["unsupportedReason"] is not None
    ]
    selected = sorted(
        entry["path"].as_posix() for entry in entries if entry["unsupportedReason"] is None
    )
    ranges = _javascript_ranges(root, selected)
    rows, violations = _count_files(root, selected, ranges)
    comment_count, code_count = (
        sum(row["commentLines"] for row in rows),
        sum(row["codeLines"] for row in rows),
    )
    ratio = comment_count / (comment_count + code_count) if comment_count + code_count else 0
    return {
        "method": "syntax-comments-v1",
        "generatedExclusions": sorted(GENERATED),
        "requiresHumanQualityReview": True,
        "ratio": ratio if not unsupported else None,
        "observedRatio": ratio,
        "coverageComplete": not unsupported,
        "unsupportedPaths": unsupported,
        "passed": not unsupported and ratio > 0.4 and not violations,
        "files": rows,
        "violations": violations,
    }


def main() -> None:
    """Output per-file counts and violation locations and decide the exit code from ratio and first-line rules.

    The ratio must be strictly greater than forty percent. The human-review flag in the report must not be interpreted
    by automation as proof of comment semantic quality. The default root comes from the script location and is
    unaffected by the caller's cwd. No command-line option skips old code or lowers the threshold.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        report = audit(Path(__file__).resolve().parents[1])
    except comment_syntax.CommentSyntaxError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2) from None
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    if report["coverageComplete"]:
        print(f"Comment ratio: {report['ratio']:.4%}; violations: {len(report['violations'])}")
    else:
        print(
            f"Comment ratio unavailable: {len(report['unsupportedPaths'])} unsupported source paths; "
            f"violations: {len(report['violations'])}"
        )
    raise SystemExit(0 if report["passed"] else 1)


if __name__ == "__main__":
    main()
