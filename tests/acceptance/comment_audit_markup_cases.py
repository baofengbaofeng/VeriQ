"""Exercise the Java and HTML source boundaries through the release comment auditor."""

from pathlib import Path

import pytest

from tests.acceptance import comment_audit_support

_write = comment_audit_support.write_source
_audit = comment_audit_support.audit
LONG = comment_audit_support.LONG_BODY


@pytest.mark.parametrize("prefix,suffix", [("//", ""), ("///*", "*/"), ("//#", ""), ("//*", "")])
def test_java_line_body_preserves_nonformal_markers(
    repository: Path, prefix: str, suffix: str
) -> None:
    """Line comments strip only the formal double slash, so hashes, stars, and block markers count toward the boundary.

    The TypeScript multi-pass stripping order must not be reused here.

    """
    body = prefix[2:] + "a" * (40 - len(prefix[2:]) - len(suffix)) + suffix
    _write(repository, "sample.java", "//" + body + "\nclass X {}\n")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.java", "commentLines": 1, "codeLines": 1}]
    assert report["violations"] == []


@pytest.mark.parametrize(
    "boundary",
    ["\n", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", " ", " "],
)
def test_java_effective_body_and_masks_keep_all_physical_breaks(
    repository: Path, boundary: str
) -> None:
    """Accepted Java block ranges keep physical lines, empty delimiters add nothing.

    Trailing same-line code survives.

    No masked code may drop or shift.
    """
    _write(repository, "sample.java", "/*a" + boundary + boundary + "*/ class X {}")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.java", "commentLines": 1, "codeLines": 1}]


@pytest.mark.parametrize(
    "boundary",
    ["\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", chr(0x2028), chr(0x2029)],
    ids=["vt", "ff", "fs", "gs", "rs", "nel", "ls", "ps"],
)
def test_java_line_comment_rows_stay_distinct(repository: Path, boundary: str) -> None:
    """A physical line break inside a real line comment must be preserved so the body counts on the next line.

    The comment must not merge with the earlier block or hide the following class declaration.

    """
    body = "a" * 40
    _write(repository, "sample.java", f"/*{body}*/ // {boundary}{body}\nclass X {{}}")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.java", "commentLines": 2, "codeLines": 1}]
    assert report["violations"] == []
    assert report["observedRatio"] == 2 / 3


@pytest.mark.parametrize("source", ["/**/ class X {}", "/*\n *\n */ class X {}", "//\nclass X {}"])
def test_java_empty_formal_delimiters_do_not_inflate_ratio(repository: Path, source: str) -> None:
    """Empty comments that hold only formal delimiters and decoration stars cannot create effective documentation lines.

    Same-line code still enters the denominator and keeps the mechanical gate failing.

    """
    _write(repository, "sample.java", source)
    assert _audit(repository)["files"] == [
        {"path": "sample.java", "commentLines": 0, "codeLines": 1}
    ]


@pytest.mark.parametrize(
    "source",
    [
        "//hidden_secret\\u000a class X {}",
        "/*safe*/ /*hidden_secret",
        'class X { String s = """\nhidden_secret',
    ],
)
def test_java_audit_cli_fails_without_partial_json(repository: Path, source: str) -> None:
    """Raw escape guards and syntax errors must fail the public command without leaking bodies or writing partial JSON.

    The error output must not contain the hidden marker.

    """
    _write(repository, "sample.java", source)
    output = repository / "report.json"
    result = comment_audit_support.run_audit_cli(repository, output, Path.cwd())
    assert result.returncode == 2
    assert not output.exists()
    assert "hidden_secret" not in result.stderr
    assert result.stdout == ""


def test_java_bare_cr_audit_cli_rejects_without_output(repository: Path) -> None:
    """A valid class after a bare carriage return must not be swallowed into a comment.

    Lost from the code denominator.

    The command must fail before writing a report even when earlier input is valid.
    """
    _write(repository, "a.java", "class A {}\n")
    _write(repository, "z.java", "// hidden_secret\rclass X {}")
    output = repository / "report.json"
    result = comment_audit_support.run_audit_cli(repository, output, Path.cwd())
    assert result.returncode == 2
    assert not output.exists()
    assert result.stdout == ""
    assert result.stderr == '"z.java": Unsupported Java bare carriage return; line 1\n'


def test_java_same_line_code_and_effective_comment_are_both_counted(
    repository: Path,
) -> None:
    """When real documentation shares a line with a class declaration, both enter the numerator.

    The code denominator.

    Empty delimiters add no ratio, and the block head skips the formal decoration line.
    """
    _write(
        repository,
        "sample.java",
        "class X {} /*" + LONG + "*/\n/*\n * " + LONG + "\n */",
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.java", "commentLines": 2, "codeLines": 1}]
    assert report["violations"] == []


def test_html_body_preserves_literal_markers_and_physical_code_positions(
    repository: Path,
) -> None:
    """Only HTML boundaries are removed, so literal markers in the body and real same-line code still count separately.

    Physical line breaks and mixed code/comment lines must enter their own counts.

    """
    text = "<p>😀</p><!--\r\n/*#" + LONG + " *\r\n*/\r\n--><p>tail</p>\r\n<!---->"
    _write(repository, "mixed.html", text)
    report = _audit(repository)
    assert report["files"] == [{"path": "mixed.html", "commentLines": 3, "codeLines": 2}]
    assert report["ratio"] == 0.6
    assert report["violations"] == [
        {
            "path": "mixed.html",
            "line": 6,
            "reason": "English comment first line must contain 40 to 120 characters",
        }
    ]


@pytest.mark.parametrize(("length", "issues"), [(39, 1), (40, 0), (120, 0), (121, 1)])
def test_html_literal_body_punctuation_contributes_to_unicode_length(
    repository: Path, length: int, issues: int
) -> None:
    """The first-line length counts Unicode code points inside the HTML boundary.

    The leading star belongs to the body.

    The closing tag and source column width cannot replace the body check.
    """
    text = "<!--*" + "a" * (length - 1) + "--><p>code</p>"
    _write(repository, "length.html", text)
    report = _audit(repository)
    assert report["files"] == [{"path": "length.html", "commentLines": 1, "codeLines": 1}]
    assert len(report["violations"]) == issues


@pytest.mark.parametrize(
    ("markup", "category"),
    [
        (
            '<div title="<!--hidden_secret-->"></div>',
            "Unsupported HTML comment context",
        ),
        ('<script src="/x.js">hidden_secret</script>', "Unsupported inline script"),
    ],
)
def test_html_audit_cli_fails_before_writing_partial_rows(
    repository: Path, markup: str, category: str
) -> None:
    """Even when the page already holds real documentation.

    Later attributes or scripts cannot relax the public audit command.

    It must keep the named path and fail before writing any file counts.
    """
    _write(repository, "a.html", "<p>code</p>")
    _write(repository, "z.html", "<!--" + LONG + "-->" + markup)
    output = repository / "report.json"
    result = comment_audit_support.run_audit_cli(repository, output, Path.cwd())
    assert result.returncode == 2
    assert not output.exists()
    assert result.stdout == ""
    assert '"z.html": ' + category in result.stderr
    assert "hidden_secret" not in result.stderr
