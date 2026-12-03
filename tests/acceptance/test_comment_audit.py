"""Comment audit acceptance tests drive the real Python audit and fixed TypeScript bridge from a tiny Git repository.

They verify that supplementary characters and raw newlines do not change counts, violation lines, or release exit codes,
while preserving existing scope and the strict ratio threshold.

Fixtures only copy four lightweight scripts and link the existing parser read-only without installing or copying the
dependency tree. Every audited fragment is controlled input, and the short comments exist to exercise failure rules
rather than project documentation.
"""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tokenize

import pytest

from tests.acceptance import comment_audit_support

LONG = (
    "Comment audit keeps real syntax ranges and checks each first line length "
    "without polluting code counts"
)
repository_fixture = comment_audit_support.repository_fixture
_write = comment_audit_support.write_source
_audit = comment_audit_support.audit


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("'汉';/*中文*/", (4, 10, 4, 10, 1, 1, "/*中文*/")),
        ("'😀';/*中😀文*/", (5, 13, 4, 11, 1, 1, "/*中😀文*/")),
        ("/*中😀文*/'😀';", (0, 8, 0, 7, 1, 1, "/*中😀文*/")),
        ("'😀';\r\n//中😀文", (7, 13, 6, 11, 2, 2, "//中😀文")),
    ],
    ids=["bmp", "nonbmp-before-and-inside", "nonbmp-after", "raw-crlf"],
)
def test_bridge_keeps_utf16_and_adds_codepoint_coordinates(
    repository: Path, text: str, expected: tuple[int, int, int, int, int, int, str]
) -> None:
    """The bridge keeps the existing UTF16 coordinates while adding code point bounds for the same real comment.

    BMP, supplementary, and raw CRLF inputs must all point at the same range, and the literal expectations are listed
    independently so the test cannot copy the mapping algorithm and hide offset errors.

    EOF never appends a newline, and the bridge text and line numbers are also checked as a compatibility contract.

    """
    _write(repository, "sample.ts", text)
    result = comment_audit_support.run_typescript_bridge(repository, ["sample.ts"])
    offset, limit, point_offset, point_limit, start, end, content = expected
    ranges = json.loads(result.stdout)["sample.ts"]
    assert ranges == [
        {
            "offset": offset,
            "limit": limit,
            "offsetCodePoint": point_offset,
            "limitCodePoint": point_limit,
            "start": start,
            "end": end,
            "text": content,
        }
    ]
    assert text[point_offset:point_limit] == content
    assert text.encode("utf-16-le")[offset * 2 : limit * 2].decode("utf-16-le") == content


@pytest.mark.parametrize(
    "text",
    [
        f"const face = '汉'; /*{LONG}*/",
        f"const face = '😀'; /*{LONG}*/",
        f"/*{LONG}😀*/ const face = '汉';",
        f"/*{LONG}*/ const face = '😀';",
        f"const face = '汉'; //{LONG}😀",
    ],
    ids=[
        "bmp",
        "nonbmp-before-eof",
        "nonbmp-inside",
        "nonbmp-after",
        "nonbmp-inside-eof",
    ],
)
def test_eof_and_mixed_code_count_each_line_once(repository: Path, text: str) -> None:
    """A mixed code and comment line without a trailing newline must be counted once each.

    Even when supplementary characters sit before or inside the comment, the ranges must not overflow or leave pseudo
    code; these fragments directly reproduce the old UTF16 indexing exception at end of file.

    The single line counts twice under the existing denominator semantics, so the ratio is one half with no
    first-line violation.

    """
    _write(repository, "sample.ts", text)
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 1, "codeLines": 1}]
    assert report["ratio"] == 0.5
    assert report["violations"] == []
    assert report["passed"] is True


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_multiline_masks_preserve_raw_line_breaks(repository: Path, newline: str) -> None:
    """Supplementary characters and raw newlines inside multiline comments keep identical positions in Node and Python.

    The mask removes only comment text while preserving the cross-line structure, the block opening shares its line
    with code, and the trailing line comment and final code line keep their positions.

    Only code sits beside the closing delimiter, so that line enters the code denominator.

    """
    text = newline.join(
        [
            f"const face = '😀'; /*{LONG}",
            " * 😀continued",
            " */ const tail = 1;",
            f"//{LONG}",
            "const done = 2;",
            "",
        ]
    )
    _write(repository, "sample.ts", text)
    assert (repository / "sample.ts").read_bytes() == text.encode("utf-8")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 3, "codeLines": 3}]
    assert report["ratio"] == 1 / 2
    assert report["violations"] == []
    assert report["passed"] is True


def test_crlf_without_supplementary_characters_preserves_following_code(
    repository: Path,
) -> None:
    """Even without supplementary characters, Python newline normalization would let the raw Node mask cover later code.

    This counterexample pins CRLF with pure BMP text separately, proving the fix preserves raw newlines and correctly
    counts the two statements outside the block.

    The standalone closing delimiters create no comment count, so the ratio still uses two effective comment lines and
    two code lines.

    """
    _write(
        repository,
        "sample.ts",
        f"const x = 1;\r\n/*{LONG}\r\ncontinued\r\n*/\r\nconst y = 2;\r\n",
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 2, "codeLines": 2}]
    assert report["ratio"] == 0.5
    assert report["violations"] == []
    assert report["passed"] is True


def test_adjacent_comments_and_slashes_in_literals_keep_exact_violation_line(
    repository: Path,
) -> None:
    """Slashes in strings, templates, and regular expressions stay code.

    Adjacent line comments check only the block head.

    A separate mixed code short comment must report line seven exactly, so the coordinate fix does not widen comment
    detection or change adjacent-block merging.

    Supplementary characters sit in all three literals, making later real comments cover the accumulated offset
    difference.
    """
    _write(
        repository,
        "sample.ts",
        'const text = "//string😀";\n'
        "const template = `/*template😀*/`;\n"
        r"const regex = /\/\/|\/\*/;" + "\n"
        f"//{LONG}\n//continuation\n\nconst x = 1; //short\n",
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 3, "codeLines": 4}]
    assert report["ratio"] == 3 / 7
    assert report["violations"] == [
        {
            "path": "sample.ts",
            "line": 7,
            "reason": "English comment first line must contain 40 to 120 characters",
        }
    ]
    assert report["passed"] is False


@pytest.mark.parametrize(
    ("first", "passed"),
    [("a" * 38 + "😀", False), ("a" * 39 + "😀", True)],
    ids=["39", "40"],
)
def test_first_line_threshold_counts_unicode_characters(
    repository: Path, first: str, passed: bool
) -> None:
    """The first-line length counts Unicode code points at the thirty-nine and forty boundaries.

    A supplementary character contributes one character and cannot pass early because of its two UTF16 units; the
    fragment has no code to disturb the ratio, so a failure can only come from the real length rule.

    Both inputs are at end of file without a trailing newline, covering code point counting together with the mask
    boundary.

    """
    _write(repository, "sample.ts", f"//{first}")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 1, "codeLines": 0}]
    assert report["ratio"] == 1
    assert report["passed"] is passed
    assert report["violations"] == (
        []
        if passed
        else [
            {
                "path": "sample.ts",
                "line": 1,
                "reason": "English comment first line must contain 40 to 120 characters",
            }
        ]
    )


@pytest.mark.parametrize(
    ("body", "reason"),
    [
        ("1" * 40, "English comment first line must contain English text"),
        ("中" * 40, "English comment first line must not contain non-English scripts"),
    ],
    ids=["no-english", "non-english-script"],
)
def test_first_line_requires_english_text_and_scripts(
    repository: Path, body: str, reason: str
) -> None:
    """A first line of valid length still fails when it has no ASCII letter or contains non-English scripts."""
    _write(repository, "sample.ts", f"//{body}")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 1, "codeLines": 0}]
    assert report["ratio"] == 1
    assert report["passed"] is False
    assert report["violations"] == [{"path": "sample.ts", "line": 1, "reason": reason}]


@pytest.mark.parametrize(
    ("code", "ratio", "passed"),
    [("const z = 3;\n", 0.4, False), ("", 0.5, True)],
    ids=["exact-40", "above-40"],
)
def test_ratio_remains_strict_with_no_quality_violations(
    repository: Path, code: str, ratio: float, passed: bool
) -> None:
    """A coverage ratio of exactly forty percent must fail while any higher value passes.

    The first lines of the two adjacent effective comments already satisfy the English length rule, ensuring the
    boundary result comes from the strict ratio comparison rather than another violation or denominator change.

    The extra code line only changes the code count, while the comment content and merging rules stay identical in
    both scenarios.

    """
    _write(repository, "sample.ts", f"//{LONG}\n//continuation\nconst x = 1;\nconst y = 2;\n{code}")
    report = _audit(repository)
    assert report["files"] == [
        {"path": "sample.ts", "commentLines": 2, "codeLines": 3 if code else 2}
    ]
    assert report["violations"] == []
    assert report["ratio"] == ratio
    assert report["passed"] is passed


def test_owned_git_scope_keeps_tests_old_files_and_only_explicit_exclusions(
    repository: Path,
) -> None:
    """Real Git enumeration includes tracked old source and unignored tests.

    Excluding only the three generated files.

    Source with the ordinary word generated in its name is still audited, so a fix cannot widen exclusions or drop old
    files.

    The excluded fragments deliberately contain invalid comments, so an accidental scope expansion would add files and
    violations to the report.
    """
    for name in ("old.ts", "tests/new.ts", "other.generated.ts"):
        _write(repository, name, f"//{LONG}\n")
    subprocess.run(["git", "add", "old.ts"], cwd=repository, check=True)
    generated = [
        "desktop/src/shared/operations.generated.ts",
        "packages/contracts/src/api.generated.ts",
        "packages/contracts/src/types.generated.ts",
    ]
    for name in [*generated, ".superpowers/private.ts", "ignored.txt"]:
        _write(repository, name, "//short\n")
    subprocess.run(["git", "add", "--force", "--", *generated], cwd=repository, check=True)
    report = _audit(repository)
    assert report == {
        "method": "syntax-comments-v1",
        "generatedExclusions": sorted(generated),
        "requiresHumanQualityReview": True,
        "ratio": 1,
        "observedRatio": 1,
        "coverageComplete": True,
        "unsupportedPaths": [],
        "passed": True,
        "files": [
            {"path": name, "commentLines": 1, "codeLines": 0}
            for name in ["old.ts", "other.generated.ts", "tests/new.ts"]
        ],
        "violations": [],
    }


@pytest.mark.parametrize(
    ("comment", "exit_code"),
    [(LONG + "😀", 0), ("x😀", 1)],
    ids=["success", "rule-failure"],
)
def test_cli_writes_report_and_returns_rule_exit_from_another_cwd(
    repository: Path, tmp_path: Path, comment: str, exit_code: int
) -> None:
    """The public command run outside the repository must still read the repository that holds the script.

    It must emit a consumable report and return success or failure under the real English first-line rule; the input
    contains a supplementary character and no trailing newline, so the CLI proves both the fix path and the release
    exit code.

    The report is written into a nested new directory, verifying parent creation without borrowing the audit return
    value as the expectation.

    """
    _write(repository, "sample.ts", f"//{comment}")
    output = tmp_path / "reports/result.json"
    result = subprocess.run(
        [
            sys.executable,
            str(repository / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        cwd=tmp_path,
        capture_output=True,
        check=False,
        text=True,
    )
    assert result.returncode == exit_code, result.stderr
    assert result.stderr == ""
    assert result.stdout == f"Comment ratio: 100.0000%; violations: {exit_code}\n"
    report = json.loads(output.read_text(encoding="utf-8"))
    assert report["method"] == "syntax-comments-v1"
    assert report["requiresHumanQualityReview"] is True
    assert report["files"] == [{"path": "sample.ts", "commentLines": 1, "codeLines": 0}]
    assert report["ratio"] == 1
    assert report["passed"] is (exit_code == 0)
    assert report["violations"] == (
        []
        if exit_code == 0
        else [
            {
                "path": "sample.ts",
                "line": 1,
                "reason": "English comment first line must contain 40 to 120 characters",
            }
        ]
    )


def test_missing_node_fails_instead_of_returning_an_empty_pass(
    repository: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the parser tool is missing the audit must propagate the real tool error instead of passing with empty.

    Ranges.

    The test keeps only the real Git executable on its private PATH and does not replace the parser, subprocess, or
    audit function.

    The environment variable is restored by pytest when the case ends, without affecting other fixtures or project
    dependencies.
    """
    _write(repository, "sample.ts", f"//{LONG}\n")
    executable = shutil.which("git")
    assert executable
    tools = tmp_path / "git-only"
    tools.mkdir()
    (tools / "git").symlink_to(executable)
    monkeypatch.setenv("PATH", str(tools))
    with pytest.raises(FileNotFoundError) as caught:
        _audit(repository)
    assert caught.value.filename == "node"


def test_missing_typescript_fails_through_real_node(repository: Path) -> None:
    """When the linked parser is missing, real Node must fail and make the Python audit raise a subprocess error.

    It must not treat source without parser results as compliant merely because the Node executable exists; the
    deletion only touches the temporary link owned by this case.

    The existing dependency target stays read-only and intact, and the error output confirms the failure really comes
    from loading the parser.

    """
    _write(repository, "sample.ts", f"//{LONG}\n")
    (repository / "packages/compiler/node_modules/typescript").unlink()
    with pytest.raises(subprocess.CalledProcessError) as caught:
        _audit(repository)
    assert caught.value.returncode != 0
    assert caught.value.cmd == ["node", "scripts/comment_ranges.mjs"]


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"], ids=["lf", "crlf", "bare-cr"])
def test_python_physical_newlines_preserve_the_code_denominator(
    repository: Path, newline: str
) -> None:
    """The three legal Python physical newlines must produce the same comment and code line counts.

    A bare carriage return in particular must not fold two statements into one line and pass input below forty
    percent; the real report pins the denominator, ratio, and gate result.

    The file is written as raw bytes with a first line of exactly sixty ASCII characters, keeping quality violations
    out of the ratio result.

    """
    text = newline.join(["#" + "a" * 60, "x=1", "y=2", ""])
    _write(repository, "sample.py", text)
    assert (repository / "sample.py").read_bytes() == text.encode("utf-8")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.py", "commentLines": 1, "codeLines": 2}]
    assert report["ratio"] == 1 / 3
    assert report["violations"] == []
    assert report["passed"] is False


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"], ids=["lf", "crlf", "bare-cr"])
def test_python_docstring_and_inline_comment_keep_physical_line_positions(
    repository: Path, newline: str
) -> None:
    """AST confirms the docstring and the tokenizer locates the inline comment under every legal physical newline.

    A bare carriage return must not shift the code deduction past later statements or let the inline comment pollute
    another line's count and first-line check.

    The first line is only an effective docstring, the second counts as both code and comment, and the third
    contributes only code, so the ratio is one half.

    """
    _write(
        repository,
        "sample.py",
        newline.join([f'"""{LONG}"""', f"x=1 #{LONG}", "y=2", ""]),
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.py", "commentLines": 2, "codeLines": 2}]
    assert report["ratio"] == 0.5
    assert report["violations"] == []
    assert report["passed"] is True


@pytest.mark.parametrize("suffix", [".ts", ".cjs", ".mts", ".cts", ".js", ".mjs", ".jsx", ".tsx"])
def test_bridge_rejects_syntax_before_emitting_any_file(repository: Path, suffix: str) -> None:
    """A mixed batch that submits a valid file before a broken file with a controlled marker must be rejected whole.

    No partial counts may be emitted, and diagnostics keep only path positions and codes.

    """
    _write(repository, "valid.ts", f"//{LONG}\n")
    name = "broken" + suffix
    marker = "private_syntax_fixture"
    _write(repository, name, f"const {marker} = ;\n")
    result = subprocess.run(
        ["node", "scripts/comment_ranges.mjs"],
        cwd=repository,
        input=json.dumps(["valid.ts", name]),
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode != 0
    assert result.stdout == ""
    assert name in result.stderr
    assert "TS1109" in result.stderr
    assert marker not in result.stderr


def test_cjs_is_counted_and_native_and_shell_fail_coverage_closed(
    repository: Path,
) -> None:
    """Even at a one hundred percent observed ratio, native source.

    Scripts must block the whole-repository conclusion.

    A partial count cannot pass the gate.
    """
    _write(repository, "sample.cjs", f"//{LONG}\n")
    _write(repository, "native.c", "int value;\n")
    _write(repository, "native.cc", "int value;\n")
    _write(repository, "sample.sh", f"cat <<'EOF'\n#{LONG}\nEOF\n")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.cjs", "commentLines": 1, "codeLines": 0}]
    assert report["observedRatio"] == 1
    assert report["ratio"] is None
    assert report["coverageComplete"] is False
    assert report["passed"] is False
    assert [item["path"] for item in report["unsupportedPaths"]] == [
        "native.c",
        "native.cc",
        "sample.sh",
    ]
    assert all(item["reason"] for item in report["unsupportedPaths"])


def test_cli_reports_ratio_unavailable_with_unsupported_source(
    repository: Path, tmp_path: Path
) -> None:
    """The command persists every unsupported path and returns failure without reporting the full score as the ratio."""
    _write(repository, "sample.ts", f"//{LONG}\n")
    _write(repository, "style.scss", "body {}\n")
    output = tmp_path / "report.json"
    result = comment_audit_support.run_audit_cli(repository, output, tmp_path)
    assert result.returncode == 1
    assert "Comment ratio unavailable" in result.stdout
    assert "100.0000%" not in result.stdout
    report = json.loads(output.read_text())
    assert report["ratio"] is None
    assert report["passed"] is False
    assert [item["path"] for item in report["unsupportedPaths"]] == ["style.scss"]


@pytest.mark.parametrize(("length", "passed"), [(120, True), (121, False)])
def test_first_line_upper_bound_counts_unicode_body(
    repository: Path, length: int, passed: bool
) -> None:
    """The body upper bound counts code points, not display columns or surrogate units.

    The final supplementary character adds only one, and a length of one hundred twenty-one must really block a pass.

    """
    _write(repository, "sample.ts", "//" + "a" * (length - 1) + "😀")
    report = _audit(repository)
    assert report["ratio"] == 1
    assert report["passed"] is passed
    assert bool(report["violations"]) is not passed


@pytest.mark.parametrize("suffix", [".jsx", ".tsx", ".cts", ".cjs", ".pyi"])
def test_new_supported_suffixes_preserve_real_language_boundaries(
    repository: Path, suffix: str
) -> None:
    """Newly supported suffixes use real language adapters, keeping pseudo comments in JSX text.

    Stubs under Python syntax.

    An explicit JSX dialect keeps pseudo comments in tag text, and declaration files go through Python syntax.
    """
    if suffix == ".pyi":
        text = f"#{LONG}\nvalue: int\n"
    elif suffix in {".jsx", ".tsx"}:
        text = f"//{LONG}\nconst element = <div>/* literal 😀 */</div>;\r\n"
    else:
        text = f"//{LONG}\nconst value = 1;\n"
    _write(repository, "sample" + suffix, text)
    report = _audit(repository)
    assert report["files"] == [{"path": "sample" + suffix, "commentLines": 1, "codeLines": 1}]
    assert report["ratio"] == 0.5
    assert report["passed"] is True


def test_typescript_without_jsx_extension_reports_native_parse_diagnostics(
    repository: Path,
) -> None:
    """A plain TypeScript suffix must keep the official parser diagnostics instead of upgrading to JSX.

    The audit only checks real syntax errors; types and compiler options belong to the owning build check.

    """
    _write(repository, "sample.ts", "const element = <div />;\n")
    with pytest.raises(subprocess.CalledProcessError):
        _audit(repository)


@pytest.mark.parametrize("suffix", [".js", ".mjs", ".cjs"])
def test_javascript_keeps_native_scriptkind_jsx_acceptance(repository: Path, suffix: str) -> None:
    """Plain scripts use the official native dialect and keep the JSX behavior the parser itself accepts.

    The audit must not invent syntax diagnostics, and pseudo comments in tag text cannot raise the ratio.

    """
    _write(
        repository,
        "sample" + suffix,
        f"//{LONG}\nconst element = <div>/* text */</div>;\n",
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample" + suffix, "commentLines": 1, "codeLines": 1}]
    assert report["ratio"] == 0.5
    assert report["passed"] is True


def test_python_strings_separators_and_empty_lines_do_not_inflate_comments(
    repository: Path,
) -> None:
    """Ordinary triple-quoted strings stay in the code denominator.

    Only AST-confirmed docstrings count as documentation.

    Standalone separators and empty lines cannot add effective comment lines.
    """
    _write(repository, "sample.py", f'"""{LONG}"""\nvalue = """ordinary\ntext"""\n#\n\n')
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.py", "commentLines": 1, "codeLines": 2}]
    assert report["ratio"] == 1 / 3


@pytest.mark.parametrize("text", ['value = "unterminated', "def invalid(:\n    pass\n"])
def test_python_invalid_source_cannot_return_a_ratio(repository: Path, text: str) -> None:
    """Unterminated strings and malformed function definitions must be rejected by the real tokenizer or syntax check.

    Invalid input cannot be treated as countable code with no comments.

    """
    _write(repository, "sample.py", text)
    with pytest.raises((SyntaxError, tokenize.TokenError)):
        _audit(repository)


def test_supported_unicode_newline_path_survives_inventory_and_bridge(
    repository: Path,
) -> None:
    """A legal source path with spaces, newlines, and Chinese characters must survive Git inventory and the Node bridge.

    Complete counts prove no per-line splitting or path quoting pollution.

    """
    name = "空 格/换\n行.cjs"
    _write(repository, name, f"//{LONG}\nconst value = '😀';\r\n")
    subprocess.run(["git", "add", "--", name], cwd=repository, check=True)
    report = _audit(repository)
    assert report["files"] == [{"path": name, "commentLines": 1, "codeLines": 1}]
    assert report["coverageComplete"] is True
    assert report["ratio"] == 0.5
    assert report["passed"] is True


def test_bridge_does_not_interpret_c_as_javascript(repository: Path) -> None:
    """Even when native file content happens to be acceptable to script syntax, the bridge must reject it by language.

    It must not return an empty success result, so future callers cannot bypass the inventory support state.

    """
    _write(repository, "native.c", "value;\n")
    result = subprocess.run(
        ["node", "scripts/comment_ranges.mjs"],
        cwd=repository,
        input='["native.c"]',
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode != 0
    assert result.stdout == ""
    assert "Unsupported source language" in result.stderr


def test_bridge_bounds_and_escapes_diagnostic_paths(repository: Path) -> None:
    """Multiple malformed inputs emit a bounded number of diagnostics, with path newlines escaped and no source text.

    Source body markers must never leak.

    """
    name = "/".join(["segment" * 10] * 4) + "/换\n行.ts"
    _write(repository, name, "const hidden_diagnostic_marker = ;\n" * 30)
    short_name = "换\n行.ts"
    _write(repository, short_name, "const hidden_diagnostic_marker = ;\n")
    result = subprocess.run(
        ["node", "scripts/comment_ranges.mjs"],
        cwd=repository,
        input=json.dumps([short_name, name]),
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode != 0
    assert result.stdout == ""
    diagnostics = result.stderr.splitlines()
    assert diagnostics[0].startswith(json.dumps(short_name, ensure_ascii=False) + ":")
    assert len(diagnostics) == 20
    assert all(len(line) < 240 for line in diagnostics)
    assert "hidden_diagnostic_marker" not in result.stderr


def test_empty_block_delimiters_cannot_raise_observed_ratio(repository: Path) -> None:
    """Pure block delimiters and empty bodies cannot add to the comment numerator.

    Real code keeps the ratio at zero.

    Inserting only empty shells must not let the repository gate pass.
    """
    _write(repository, "sample.ts", "/**\n *\n\n */\nconst value = 1;\n")
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.ts", "commentLines": 0, "codeLines": 1}]
    assert report["ratio"] == 0
    assert report["passed"] is False


def test_python_ast_docstrings_cover_class_sync_and_async_bodies(
    repository: Path,
) -> None:
    """Module, class, and sync or async function docstrings must be confirmed by AST.

    Removed from the code denominator.

    Ordinary strings in function bodies still count as code.
    """
    _write(
        repository,
        "sample.py",
        f'"""{LONG}"""\nclass Example:\n    """{LONG}"""\n'
        f'    def method(self):\n        """{LONG}"""\n        return 1\n'
        f'async def task():\n    """{LONG}"""\n    value = "ordinary"\n',
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.py", "commentLines": 4, "codeLines": 5}]
    assert report["ratio"] == 4 / 9
    assert report["violations"] == []
    assert report["passed"] is True


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_shell_shebang_is_code_and_heredoc_hashes_are_data(repository: Path, newline: str) -> None:
    """The interpreter shebang stays as code, heredoc hashes are excluded, and an inline comment counts beside its code.

    Heredoc data cannot inflate the ratio.

    """
    _write(
        repository,
        "sample.sh",
        newline.join(
            [
                "#!/bin/sh",
                "cat <<'EOF'",
                "#" + LONG,
                "data😀",
                "EOF",
                "printf '#data' #" + LONG,
                "",
            ]
        ),
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.sh", "commentLines": 1, "codeLines": 6}]
    assert report["violations"] == []
    assert report["ratio"] == 1 / 7
    assert report["coverageComplete"] is True
    assert report["passed"] is False


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_css_literals_empty_separators_and_mixed_lines(repository: Path, newline: str) -> None:
    """Pseudo comments in style URLs and strings stay as code, empty separators add nothing.

    Mixed lines count twice.

    The standalone empty delimiter contributes no numerator.
    """
    _write(
        repository,
        "sample.css",
        newline.join(
            [
                'a { content: "/*data😀*/"; x: url(https://a/a//path); }',
                "/**/",
                "/*",
                " *",
                " */",
                "a {} /*" + LONG + "*/",
            ]
        ),
    )
    report = _audit(repository)
    assert report["files"] == [{"path": "sample.css", "commentLines": 1, "codeLines": 2}]
    assert report["ratio"] == 1 / 3
    assert len(report["violations"]) == 1
    assert report["violations"][0]["line"] == 2


@pytest.mark.parametrize(
    "syntax", [(".css", "/*", "*/"), (".sh", "#!/bin/sh\n#", ""), (".java", "/*", "*/")]
)
@pytest.mark.parametrize(("length", "valid"), [(39, False), (40, True), (120, True), (121, False)])
def test_new_comment_bodies_use_unicode_limits_independent_of_width(
    repository: Path, syntax: tuple[str, str, str], length: int, valid: bool
) -> None:
    """After removing the delimiters, new language bodies are checked by code point boundaries.

    Separate from width limits.

    A character count must not be confused with display columns.
    """
    suffix, prefix, postfix = syntax
    _write(repository, "sample" + suffix, prefix + "a" * (length - 1) + "😀" + postfix)
    report = _audit(repository)
    assert bool(report["violations"]) is not valid
    assert report["files"][0]["commentLines"] == 1
    assert report["files"][0]["codeLines"] == (1 if suffix == ".sh" else 0)


@pytest.mark.parametrize(
    ("name", "text"),
    [
        ("broken.css", '/*valid*/ a {x:"hidden_secret}'),
        ("broken.sh", "#!/bin/sh\n#valid\ncat <<'EOF'\nhidden_secret"),
    ],
)
def test_new_parser_cli_rejects_entire_report_without_source_leaks(
    repository: Path, tmp_path: Path, name: str, text: str
) -> None:
    """The real command must reject the whole report when a file begins with a valid comment.

    Later has broken syntax.

    The error log keeps only the path category and line number and must not copy sensitive source markers.
    """
    _write(repository, name, text)
    output = tmp_path / "rejected.json"
    result = subprocess.run(
        [
            sys.executable,
            str(repository / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2
    assert not output.exists()
    assert "hidden_secret" not in result.stderr
    assert name in result.stderr
    assert "line" in result.stderr


@pytest.mark.parametrize(
    ("name", "source", "comments", "code"),
    [
        ("empty.css", "a {} /**/", 0, 1),
        ("empty.sh", "#!/bin/sh\nprintf value # ***", 0, 2),
        ("mixed.css", "a {} /*first\n * continued\n */ a {}", 2, 2),
    ],
)
def test_new_families_count_only_effective_comment_body_lines(
    repository: Path, name: str, source: str, comments: int, code: int
) -> None:
    """New languages count only real comment body lines, so empty delimiters.

    Closing-line code cannot create documentation.

    Non-empty body and code on one line still each contribute once.
    """
    _write(repository, name, source)
    report = _audit(repository)
    assert report["files"] == [{"path": name, "commentLines": comments, "codeLines": code}]


def test_css_ambiguous_url_cannot_return_partial_audit(repository: Path) -> None:
    """Pseudo comments in unquoted URLs must block the whole audit even when a mature syntax marker recognizes them.

    The audit cannot skip the path or count the recognized top-level comment as partial success.

    """
    _write(repository, "ambiguous.css", "/*" + LONG + "*/ a{x:url(foo/*data*/bar)}")
    with pytest.raises(ValueError, match="Unsupported CSS comment context"):
        _audit(repository)


@pytest.mark.parametrize(
    ("name", "opening", "closing"),
    [("sample.ts", "//", ""), ("sample.css", "/*", "*/")],
)
def test_typescript_hash_in_body_preserves_existing_first_line_length(
    repository: Path, name: str, opening: str, closing: str
) -> None:
    """A hash inside a script comment body is effective text.

    Shell stripping cannot change the forty-character boundary.
    """
    _write(repository, name, opening + "#" + "a" * 39 + closing)
    report = _audit(repository)
    assert report["violations"] == []
    assert report["files"] == [{"path": name, "commentLines": 1, "codeLines": 0}]
    assert report["ratio"] == 1
    assert report["passed"] is True


@pytest.mark.parametrize(
    "body",
    [
        "/*" + "a" * 38,
        "a" * 38 + "*/",
        "*" + "a" * 39,
        "//" + "a" * 38,
        "#" + "a" * 39,
    ],
    ids=[
        "opening-literal",
        "closing-literal",
        "star-literal",
        "slash-literal",
        "hash-literal",
    ],
)
def test_shell_body_keeps_literal_c_style_delimiters(repository: Path, body: str) -> None:
    """Slashes and stars after a script hash are ordinary body text and must not be stripped as style block delimiters.

    Stripping them would change the real first-line boundary at exactly forty characters.

    """
    _write(repository, "sample.sh", "#!/bin/sh\n#" + body)
    report = _audit(repository)
    assert report["violations"] == []
    assert report["files"] == [{"path": "sample.sh", "commentLines": 1, "codeLines": 1}]
    assert report["passed"] is True


@pytest.mark.parametrize(
    "newline",
    ["\n", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", " ", " "],
    ids=["lf", "crlf", "vt", "ff", "fs", "gs", "rs", "nel", "ls", "ps"],
)
@pytest.mark.parametrize("language", ["css", "shell"])
def test_new_family_masks_preserve_physical_breaks_and_trailing_code(
    repository: Path, newline: str, language: str
) -> None:
    """Physical separators inside comments must remain in the mask, or empty rows would shift and swallow later code.

    A false rise in the observed ratio would otherwise result.

    """
    if language == "css":
        name = "sample.css"
        source = "/*" + LONG + newline * 2 + "*/\na{}\n"
        code_lines = 1
    else:
        name = "sample.sh"
        source = "#!/bin/sh\n#" + LONG + newline * 2 + "\nprintf value\n"
        code_lines = 2
    _write(repository, name, source)
    report = _audit(repository)
    assert report["files"] == [{"path": name, "commentLines": 1, "codeLines": code_lines}]
    assert report["violations"] == []
    assert report["observedRatio"] == 1 / (1 + code_lines)
    assert report["passed"] is (language == "css")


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
    result = subprocess.run(
        [
            sys.executable,
            str(repository / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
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
    result = subprocess.run(
        [
            sys.executable,
            str(repository / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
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
    result = subprocess.run(
        [
            sys.executable,
            str(repository / "scripts/comment_audit.py"),
            "--output",
            str(output),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2
    assert not output.exists()
    assert result.stdout == ""
    assert '"z.html": ' + category in result.stderr
    assert "hidden_secret" not in result.stderr
