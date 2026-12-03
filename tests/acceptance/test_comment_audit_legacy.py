"""Python and TypeScript acceptance tests pin physical newlines and real body boundaries with raw bytes.

The tests drive the published audit entry point through a shared temporary repository.
"""

from collections.abc import Mapping
import json
import pathlib

import pytest

from tests.acceptance import comment_audit_support

repository_fixture = comment_audit_support.repository_fixture
LEGACY_BODY = "Legacy fixture validates docstrings and code"


def _assert_legacy_report(
    report: Mapping[str, object],
    name: str,
    counts: tuple[int, int],
    violation_lines: tuple[int, ...],
) -> None:
    """Hand-counted lines and violation positions lock the report contract and confirm the strict ratio.

    First-line gate.
    """
    comments, code = counts
    ratio = comments / (comments + code)
    assert report["files"] == [{"path": name, "commentLines": comments, "codeLines": code}]
    assert report["ratio"] == report["observedRatio"] == ratio
    assert report["coverageComplete"] is True
    assert report["unsupportedPaths"] == []
    assert report["violations"] == [
        {
            "path": name,
            "line": line,
            "reason": "English comment first line must contain 40 to 120 characters",
        }
        for line in violation_lines
    ]
    assert report["passed"] is (ratio > 0.4 and not violation_lines)


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"], ids=["lf", "crlf", "cr"])
def test_legacy_python_docstring_closer_retains_neighboring_code(
    repository: pathlib.Path, newline: str
) -> None:
    """A closing line holding only docstring quotes.

    An assignment counts only code under all three real physical newlines.

    Each newline reproduces the old implementation that lost code and wrongly added body lines.
    """
    name = "sample.py"
    source = newline.join([f'"""{LEGACY_BODY}', '"""; x = 1', "x = 2", ""])
    comment_audit_support.write_source(repository, name, source)
    assert (repository / name).read_bytes() == source.encode("utf-8")
    _assert_legacy_report(comment_audit_support.audit(repository), name, (1, 2), ())


@pytest.mark.parametrize(
    ("source", "counts", "violation_lines"),
    [
        pytest.param(f'"""{LEGACY_BODY}"""; x=1\n', (1, 1), (), id="same-line"),
        pytest.param(f'class Example: """{LEGACY_BODY}😀"""; x=1\n', (1, 1), (), id="class"),
        pytest.param(f'def example(): """{LEGACY_BODY}😀"""; x=1\n', (1, 1), (), id="function"),
        pytest.param(
            f'async def task(): (u"{LEGACY_BODY}😀" "continued"); x=1\r\n',
            (1, 1),
            (),
            id="async-function-concatenated",
        ),
        pytest.param(
            f'(\r    "{LEGACY_BODY[:22]}"\r    r"{LEGACY_BODY[22:]}😀"\r); x=1\r',
            (2, 1),
            (1,),
            id="parenthesized-short-first",
        ),
        pytest.param(
            f'("{LEGACY_BODY[:22]}" "{LEGACY_BODY[22:]}😀"); x=1 #short\n',
            (1, 1),
            (1,),
            id="same-line-concatenated-and-hash",
        ),
        pytest.param(
            f'(\n    #short\n    "{LEGACY_BODY}"\n); x=1\n',
            (2, 1),
            (2,),
            id="hash-inside-parentheses",
        ),
        pytest.param(f'"""short\\n{LEGACY_BODY}"""; x=1\n', (1, 1), (), id="escaped-newline"),
        pytest.param(f'"""{LEGACY_BODY}""";\n', (1, 0), (), id="optional-semicolon"),
        pytest.param(f'x = """{LEGACY_BODY}😀\ncontinued"""\n', (0, 2), (), id="ordinary-string"),
    ],
)
def test_legacy_python_docstrings_use_physical_literal_text(
    repository: pathlib.Path,
    source: str,
    counts: tuple[int, int],
    violation_lines: tuple[int, ...],
) -> None:
    """Cases pin the host and syntax coordinates of real docstrings.

    Source concatenation aggregates by physical line.

    Escapes and parentheses cannot hide a short body or same-line code.
    """
    name = "sample.py"
    comment_audit_support.write_source(repository, name, source)
    _assert_legacy_report(comment_audit_support.audit(repository), name, counts, violation_lines)


@pytest.mark.parametrize(
    "separator",
    ["\f", "\v", "\x1c", "\x1d", "\x1e", "\x85", chr(0x2028), chr(0x2029)],
    ids=["ff", "vt", "fs", "gs", "rs", "nel", "ls", "ps"],
)
def test_legacy_python_separators_inside_literals_keep_token_line_numbers(
    repository: pathlib.Path, separator: str
) -> None:
    """Control characters and Unicode separators inside a string do not move Python tokenizer line numbers.

    A later blank physical line also cannot mask the final assignment.

    """
    name = "sample.py"
    comment_audit_support.write_source(
        repository, name, f'#{LEGACY_BODY}\nliteral="x{separator}😀"\n\nvalue=1\n'
    )
    _assert_legacy_report(comment_audit_support.audit(repository), name, (1, 2), ())


@pytest.mark.parametrize(
    "separator",
    ["\f", "\v", "\x1c", "\x1d", "\x1e", "\x85"],
    ids=["ff", "vt", "fs", "gs", "rs", "nel"],
)
def test_legacy_typescript_separators_inside_literals_do_not_add_rows(
    repository: pathlib.Path, separator: str
) -> None:
    """Non-newline characters in both a line comment and a string stay on their original rows and never add code lines.

    The real comment must not split into extra body lines.

    """
    name = "sample.ts"
    comment_audit_support.write_source(
        repository,
        name,
        f'//{LEGACY_BODY}{separator}continued\nconst literal="x{separator}😀";\n\n',
    )
    _assert_legacy_report(comment_audit_support.audit(repository), name, (1, 1), ())


@pytest.mark.parametrize("newline", [chr(0x2028), chr(0x2029), "\r"], ids=["ls", "ps", "cr"])
def test_legacy_typescript_masks_keep_compiler_line_terminators(
    repository: pathlib.Path, newline: str
) -> None:
    """The bridge comment line count and raw code point slice are pinned.

    Then the mask keeps ECMAScript line terminators.

    Both later code lines must still enter the denominator.
    """
    name = "sample.ts"
    content = f"/*{LEGACY_BODY}{newline}{newline}*/"
    source = content + "\nconst a='😀';\nconst b=2;\n"
    comment_audit_support.write_source(repository, name, source)
    result = comment_audit_support.run_typescript_bridge(repository, [name])
    assert result.stderr == ""
    assert json.loads(result.stdout)[name] == [
        {
            "start": 1,
            "end": 3,
            "offset": 0,
            "limit": 50,
            "offsetCodePoint": 0,
            "limitCodePoint": 50,
            "text": content,
        }
    ]
    assert source[:50] == content
    assert source.encode("utf-16-le")[:100].decode("utf-16-le") == content
    _assert_legacy_report(comment_audit_support.audit(repository), name, (1, 2), ())


@pytest.mark.parametrize(
    ("name", "source", "counts", "violation_lines"),
    [
        pytest.param("sample.ts", "const x=1; /**/\n", (0, 1), (1,), id="empty-ts-block"),
        pytest.param("sample.ts", "const x=1; //\n", (0, 1), (1,), id="empty-ts-line"),
        pytest.param("sample.py", "x=1 #\n", (0, 1), (1,), id="empty-python-hash"),
        pytest.param(
            "sample.py",
            f"x=1 #{LEGACY_BODY}\n",
            (1, 1),
            (),
            id="python-hash-with-body",
        ),
        pytest.param(
            "sample.ts",
            f"const x=1; /*{LEGACY_BODY}*/\n",
            (1, 1),
            (),
            id="ts-block-with-body",
        ),
        pytest.param(
            "sample.ts",
            f"/*{LEGACY_BODY}😀\n * continued line */ const x=1;\n",
            (2, 1),
            (),
            id="ts-closer-with-body-and-code",
        ),
        pytest.param(
            "sample.ts",
            "///*" + "a" * 36 + "*/\nconst x=1;\n",
            (1, 1),
            (),
            id="ts-line-literal-block-markers",
        ),
        pytest.param(
            "sample.py",
            "##" + "a" * 39 + "\nx=1\n",
            (1, 1),
            (),
            id="python-hash-literal-marker",
        ),
    ],
)
def test_legacy_effective_body_excludes_only_syntactic_delimiters(
    repository: pathlib.Path,
    name: str,
    source: str,
    counts: tuple[int, int],
    violation_lines: tuple[int, ...],
) -> None:
    """Empty delimiters beside code cannot become an effective body.

    Real body text on a closing line still counts.

    Literal markers inside a formal line comment also participate.
    """
    comment_audit_support.write_source(repository, name, source)
    _assert_legacy_report(comment_audit_support.audit(repository), name, counts, violation_lines)


@pytest.mark.parametrize(
    ("name", "source", "violation_line"),
    [
        pytest.param(
            "sample.py",
            f'"""{LEGACY_BODY}"""\n#short\nx=1\n',
            2,
            id="python-doc-then-hash",
        ),
        pytest.param(
            "sample.ts",
            f"/*\n * {LEGACY_BODY}\n */\n//short\nconst x=1;\n",
            4,
            id="ts-multiline-block-then-line",
        ),
        pytest.param(
            "sample.ts",
            f"/*{LEGACY_BODY}*/\n//short\nconst x=1;\n",
            2,
            id="ts-single-line-block-then-line",
        ),
        pytest.param(
            "sample.ts",
            f"//{LEGACY_BODY}\n/*short*/\nconst x=1;\n",
            2,
            id="ts-line-then-block",
        ),
    ],
)
def test_legacy_different_comment_kinds_check_their_own_first_line(
    repository: pathlib.Path, name: str, source: str, violation_line: int
) -> None:
    """Line comments continue only adjacent line comments.

    A short body beside a valid block records its violation line.

    A docstring or star block on a neighboring line must not absorb that body.
    """
    comment_audit_support.write_source(repository, name, source)
    _assert_legacy_report(comment_audit_support.audit(repository), name, (2, 1), (violation_line,))


@pytest.mark.parametrize(
    ("name", "marker", "code"),
    [("sample.py", "#", "x=1"), ("sample.ts", "//", "const x=1;")],
)
def test_legacy_adjacent_line_comments_keep_existing_group_boundaries(
    repository: pathlib.Path, name: str, marker: str, code: str
) -> None:
    """Same-type comments group by adjacent physical lines, and a blank or code-only line opens a new block.

    Code prefixes and indentation differences keep the existing behavior.

    """
    comment_audit_support.write_source(
        repository,
        name,
        f"{code} {marker}{LEGACY_BODY}\n   {marker}continued\n\n"
        f"{marker}{LEGACY_BODY}\n\n{marker}short\n{marker}{LEGACY_BODY}\n{code}\n{marker}short\n",
    )
    _assert_legacy_report(comment_audit_support.audit(repository), name, (6, 2), (6, 9))


def test_legacy_python_docstring_gate_cli_rejects_the_corrected_denominator(
    repository: pathlib.Path, tmp_path: pathlib.Path
) -> None:
    """The published entry from a temporary repository shows the corrected denominator turning the sample into a.

    Failure exit.

    It must also write the complete report for inspection.
    """
    name = "sample.py"
    comment_audit_support.write_source(repository, name, f'"""{LEGACY_BODY}\n"""; x = 1\nx = 2\n')
    output = tmp_path / "result.json"
    result = comment_audit_support.run_audit_cli(repository, output, tmp_path)
    assert result.stderr == ""
    _assert_legacy_report(json.loads(output.read_text(encoding="utf-8")), name, (1, 2), ())
    assert result.returncode == 1
    assert result.stdout == "Comment ratio: 33.3333%; violations: 0\n"
