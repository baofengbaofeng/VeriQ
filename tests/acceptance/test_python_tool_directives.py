"""
Verify counting eligibility for Python pinned type comments through the real audit entry.

Prove actual consumption of two exact markers with mypy static checks.

Synthetic expressions provide clear token and host boundaries, and synthetic modules are only audited or type-checked.
"""

import ast
from collections.abc import Mapping
from importlib import metadata
import json
import os
import pathlib
import re
import subprocess
import sys

import pytest

from tests.acceptance import comment_audit_support

repository_fixture = comment_audit_support.repository_fixture

_MARKERS = ("# type: ignore[no-any-return]", "# type: ignore[arg-type]")
_BODY = "The caller keeps the input path and reports read failures."
_BODY_ISSUE = "English comment first line must contain 40 to 120 characters"


def _assert_counts(
    report: Mapping[str, object],
    comments: int,
    code: int,
    issue_lines: tuple[int, ...] = (),
) -> None:
    """
    Check file counts and first-body diagnostics against expectations derived per physical line.

    Confirm the complete report is decided jointly by the strict ratio and independent body issues.
    """
    ratio = comments / (comments + code)
    assert report["method"] == "syntax-comments-v1"
    assert report["coverageComplete"] is True
    assert report["unsupportedPaths"] == []
    assert report["files"] == [{"path": "sample.py", "commentLines": comments, "codeLines": code}]
    assert report["ratio"] == report["observedRatio"] == ratio
    assert report["violations"] == [
        {"path": "sample.py", "line": line, "reason": _BODY_ISSUE} for line in issue_lines
    ]
    assert report["passed"] is (ratio > 0.4 and not issue_lines)


@pytest.mark.parametrize("marker", _MARKERS)
def test_inline_tool_marker_keeps_code(
    repository: pathlib.Path, tmp_path: pathlib.Path, marker: str
) -> None:
    """
    An exact marker on an assignment contributes no explanation and adds no code line.

    A repository containing only that line is still rejected by the real command due to a zero comment ratio.
    """
    comment_audit_support.write_source(repository, "sample.py", f"value = call(1)  {marker}\n")
    output = tmp_path / "audit.json"
    result = comment_audit_support.run_audit_cli(repository, output, tmp_path)
    assert result.returncode == 1
    assert result.stderr == ""
    report = json.loads(output.read_text(encoding="utf-8"))
    assert set(report) == {
        "method",
        "generatedExclusions",
        "requiresHumanQualityReview",
        "ratio",
        "observedRatio",
        "coverageComplete",
        "unsupportedPaths",
        "passed",
        "files",
        "violations",
    }
    assert report["requiresHumanQualityReview"] is True
    _assert_counts(report, 0, 1)


@pytest.mark.parametrize("marker", _MARKERS)
@pytest.mark.parametrize("argument", ["1", "名称", '"中😀"'], ids=["number", "name", "string"])
def test_known_marker_on_argument_line(
    repository: pathlib.Path, marker: str, argument: str
) -> None:
    """
    Number, name, and string tokens each occupy an argument line of a multi-line call.

    Marker recognition and code retention on that line apply to all three actual hosts.
    """
    source = f"value = call(\n    {argument},  {marker}\n)\n"
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 0, 3)


@pytest.mark.parametrize("marker", _MARKERS)
@pytest.mark.parametrize("newline", ["\r\n", "\r", "\n"], ids=["crlf", "cr", "lf"])
def test_marker_preserves_physical_lines_after_unicode(
    repository: pathlib.Path, marker: str, newline: str
) -> None:
    """Write one standalone code line, then place the marker after a second code line with Chinese.

    Supplementary characters.

    Under all three newline styles, the following short explanation must belong to the third line.
    """
    source = newline.join(["first = 1", f'名称 = "中😀"  {marker}', "# short note", ""])
    sample = repository / "sample.py"
    comment_audit_support.write_source(repository, "sample.py", source)
    assert sample.read_bytes() == source.encode("utf-8")
    _assert_counts(comment_audit_support.audit(repository), 1, 2, (3,))


@pytest.mark.parametrize("marker", _MARKERS)
def test_closing_delimiter_is_not_tool_host(repository: pathlib.Path, marker: str) -> None:
    """
    A multi-line call's closing bracket is still a non-empty code line, but contains only a delimiter.

    A complete tool spelling at its end must still be accepted as an ordinary explanation.
    """
    source = f"value = call(\n    1,\n)  {marker}\n"
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 1, 3, (3,))


@pytest.mark.parametrize("marker", _MARKERS)
def test_multiline_string_end_is_not_tool_host(repository: pathlib.Path, marker: str) -> None:
    """
    Both ends of an ordinary triple-quoted string occupy code lines.

    A marker on the closing line must not borrow the string token started on the previous line for same-line
    tool status.
    """
    source = f'value = """start\nend"""  {marker}\n'
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 1, 2, (2,))


@pytest.mark.parametrize("marker", _MARKERS)
def test_standalone_marker_stays_ordinary(repository: pathlib.Path, marker: str) -> None:
    """
    Even when the previous line has usable code, tool status must not pass to a standalone explanation on the next line.

    Counting is per line, and body issues are reported on the line where the marker actually appears.
    """
    comment_audit_support.write_source(repository, "sample.py", f"value = call(1)\n{marker}")
    _assert_counts(comment_audit_support.audit(repository), 1, 1, (2,))


@pytest.mark.parametrize(
    ("spelling", "issue_lines"),
    [
        pytest.param("# type: ignore[other-code]", (1,), id="unknown-code"),
        pytest.param("# type: ignore[arg-type,no-any-return]", (1,), id="multiple-codes"),
        pytest.param("# type: ignore", (1,), id="bare-ignore"),
        pytest.param("# type: ignroe[arg-type]", (1,), id="misspelling"),
        pytest.param("# type: Ignore[arg-type]", (1,), id="wrong-case"),
        pytest.param("# prefix type: ignore[arg-type]", (1,), id="body-prefix"),
        pytest.param("#type:ignore[arg-type]", (1,), id="changed-spacing"),
        pytest.param(f"{_MARKERS[1]} ", (1,), id="trailing-space"),
        pytest.param(f"{_MARKERS[1]}  # note", (1,), id="extra-short-body"),
        pytest.param(f"{_MARKERS[1]}  # {_BODY}", (), id="extra-valid-english-body"),
        pytest.param(
            f"{_MARKERS[1]}  # " + "ordinary prose without any non-English characters",
            (),
            id="long-english-body",
        ),
    ],
)
def test_unknown_or_augmented_marker_stays_ordinary(
    repository: pathlib.Path, spelling: str, issue_lines: tuple[int, ...]
) -> None:
    """
    Spelling changes and appended bodies both keep the whole ordinary comment counted.

    A sufficiently long valid English body has no issue, while short notes are rejected.
    """
    source = f"value = call(1)  {spelling}\n"
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 1, 1, issue_lines)


@pytest.mark.parametrize("marker", _MARKERS)
def test_literal_tool_spelling_has_no_comment_role(repository: pathlib.Path, marker: str) -> None:
    """
    Hash signs and tool spellings inside string literals remain ordinary code characters.

    The assignment contributes one code line and has no standalone comment or body diagnostic.
    """
    comment_audit_support.write_source(repository, "sample.py", f'value = "{marker}"\n')
    _assert_counts(comment_audit_support.audit(repository), 0, 1)


@pytest.mark.parametrize("marker", _MARKERS)
def test_docstring_tool_spelling_keeps_documentation(repository: pathlib.Path, marker: str) -> None:
    """
    Tool spellings inside a docstring are part of the document text.

    The first-line explanation and the line containing the tool spelling both count as body, while an assignment after
    the docstring counts separately as code.
    """
    source = f'"""{_BODY}\n{marker}\n"""\nvalue = 1\n'
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 2, 1)


@pytest.mark.parametrize("marker", _MARKERS)
@pytest.mark.parametrize(
    ("template", "counts", "issue_lines"),
    [
        pytest.param('"""{body}"""; value = 1  {marker}\n', (1, 1), (), id="code-after-docstring"),
        pytest.param('"""{body}""";  {marker}\n', (1, 0), (1,), id="docstring-and-semicolon"),
        pytest.param('(\n    "{body}"  {marker}\n)\n', (1, 0), (2,), id="inside-docstring-range"),
    ],
)
def test_docstring_boundary_keeps_only_real_code_hosts(
    repository: pathlib.Path,
    marker: str,
    template: str,
    counts: tuple[int, int],
    issue_lines: tuple[int, ...],
) -> None:
    """
    A same-line docstring is still counted independently.

    Only actual statements outside the docstring range qualify a tool marker; semicolons and strings inside
    the range are insufficient.
    """
    source = template.format(body=_BODY, marker=marker)
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), *counts, issue_lines)


@pytest.mark.parametrize("marker", _MARKERS)
def test_auxiliary_type_comment_failure_keeps_default_parser(
    repository: pathlib.Path, marker: str
) -> None:
    """
    A call accepted by the ordinary AST carries a type comment rejected by the auxiliary grammar.

    A blank line separates the next marker so both body blocks are still reported separately.
    """
    source = f"print(1)  # type: int\n\nvalue = call(1)  {marker}\n"
    ast.parse(source)
    with pytest.raises(SyntaxError):
        ast.parse(source, type_comments=True)
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 2, 2, (1, 3))


def test_invalid_default_python_syntax_writes_no_partial_report(
    repository: pathlib.Path, tmp_path: pathlib.Path
) -> None:
    """
    Place a real Python syntax error after a countable file.

    The function still propagates the parse failure, and the command refuses to write any partial report.
    """
    comment_audit_support.write_source(repository, "earlier.py", f"# {_BODY}\nvalue = 1\n")
    comment_audit_support.write_source(repository, "sample.py", "if True print(1)\n")
    with pytest.raises(SyntaxError, match="invalid syntax"):
        comment_audit_support.audit(repository)
    output = tmp_path / "audit.json"
    result = comment_audit_support.run_audit_cli(repository, output, tmp_path)
    assert result.returncode == 1
    assert result.stdout == ""
    assert "SyntaxError: invalid syntax" in result.stderr
    assert not output.exists()


@pytest.mark.parametrize("marker", _MARKERS)
@pytest.mark.parametrize(
    ("body", "issue_lines"), [("short note", (2,)), (_BODY, ())], ids=["short", "valid"]
)
def test_adjacent_ordinary_comment_keeps_own_first_body(
    repository: pathlib.Path, marker: str, body: str, issue_lines: tuple[int, ...]
) -> None:
    """
    A qualified end-of-line tool token is followed by an ordinary English explanation.

    The second line must independently become the first body line; a short note reports an issue while a
    complete body passes the gate independently.
    """
    source = f"value = call(1)  {marker}\n# {body}\n"
    comment_audit_support.write_source(repository, "sample.py", source)
    _assert_counts(comment_audit_support.audit(repository), 1, 1, issue_lines)


_MYPY_EXACT = (
    "from typing import Any\n\n"
    "def load() -> Any:\n"
    "    return 1\n\n"
    "def typed_return() -> int:\n"
    f"    return load()  {_MARKERS[0]}\n\n"
    "def typed_arg(value: str) -> None:\n"
    "    pass\n\n"
    f"typed_arg(1)  {_MARKERS[1]}\n"
)
_MYPY_CASES = (
    ("exact", _MYPY_EXACT, 0, ()),
    (
        "missing",
        _MYPY_EXACT.replace(f"  {_MARKERS[0]}", "").replace(f"  {_MARKERS[1]}", ""),
        1,
        ("no-any-return", "arg-type"),
    ),
    (
        "unused",
        _MYPY_EXACT.replace("return load()", "return 1").replace(
            "typed_arg(1)", 'typed_arg("valid")'
        ),
        1,
        ("unused-ignore", "unused-ignore"),
    ),
    ("typo", _MYPY_EXACT.replace("type: ignore", "type: ignroe"), 2, ("syntax",)),
)


def _mypy_environment(directory: pathlib.Path) -> dict[str, str]:
    """
    Preserve the executable search path and system directories for the static-check process.

    Confine temporary paths to the fixture and avoid inheriting project plugins or credential variables.
    """
    return {
        "PATH": os.environ.get("PATH", os.defpath),
        **{name: os.environ[name] for name in ("SYSTEMROOT", "WINDIR") if name in os.environ},
        "TMPDIR": str(directory),
        "TEMP": str(directory),
        "TMP": str(directory),
    }


def _mypy_command(config: pathlib.Path, sample: pathlib.Path) -> list[str]:
    """
    All synthetic variants use the same strict configuration and target version.

    Isolate installed type packages and incremental caches to compare diagnostics produced by actual consumption.
    """
    return [
        sys.executable,
        "-I",
        "-B",
        "-m",
        "mypy",
        "--config-file",
        str(config),
        "--strict",
        "--no-incremental",
        f"--cache-dir={os.devnull}",
        "--no-site-packages",
        "--python-version",
        "3.12",
        "--show-error-codes",
        "--no-color-output",
        str(sample),
    ]


@pytest.mark.parametrize(
    ("source", "exit_code", "codes"),
    [
        pytest.param(source, exit_code, codes, id=label)
        for label, source, exit_code, codes in _MYPY_CASES
    ],
)
def test_real_mypy_consumes_exact_markers(
    tmp_path: pathlib.Path, source: str, exit_code: int, codes: tuple[str, ...]
) -> None:
    """Real mypy produces different diagnostics for exact markers, removed markers, unused markers.

    Keyword misspellings.

    It always only statically reads synthetic source.
    """
    assert metadata.version("mypy") == "1.19.1"
    config = tmp_path / "mypy.ini"
    sample = tmp_path / "sample.py"
    config.write_text("[mypy]\n", encoding="utf-8")
    sample.write_text(source, encoding="utf-8")
    result = subprocess.run(
        _mypy_command(config, sample),
        cwd=tmp_path,
        env=_mypy_environment(tmp_path),
        capture_output=True,
        check=False,
        timeout=30,
        encoding="utf-8",
    )
    assert result.returncode == exit_code, (result.stdout, result.stderr)
    assert result.stderr == ""
    assert tuple(re.findall(r"\[([a-z-]+)\]$", result.stdout, flags=re.MULTILINE)) == codes
