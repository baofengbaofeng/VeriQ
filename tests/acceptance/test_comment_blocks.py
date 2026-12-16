"""Block-comment layout acceptance covers delimiter-only lines and raw-string protection.

Real temporary repositories also verify that generated sources can be checked but never rewritten by the fixer.

Comment body length and explanation quality belong to a separate gate; the short fixtures here only verify
lexical and layout behavior and do not substitute for valid documentation in repository sources.
"""

import importlib.util
from pathlib import Path
import subprocess
import sys
import types
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/comment_blocks.py"


@pytest.fixture(name="formatter")
def formatter_fixture(monkeypatch: pytest.MonkeyPatch) -> Any:
    """Acceptance loads the actual layout tool and its shared source enumerator directly.

    It keeps input handling consistent with the official command without duplicating the formatting algorithm in tests.
    """
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    spec = importlib.util.spec_from_file_location("veriq_comment_blocks", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("opening", ["/**", "/*", "/*!"])
def test_delimiters_and_body_have_separate_lines(formatter: Any, opening: str) -> None:
    """All three standalone block-comment forms split delimiters from the body without changing the kind.

    The body uses a consistent star prefix after the first line break.
    """
    original = opening + " first line\n * second line */"
    expected = opening + "\n * first line\n * second line\n */"
    assert formatter.normalize_block(original) == expected
    assert formatter.normalize_block(expected) == expected


def test_normalization_preserves_relative_code_indentation(formatter: Any) -> None:
    """Blank paragraph lines and the relative indentation of code examples in documentation must be preserved.

    Reindenting source must not erase the body spaces that Markdown code blocks rely on.
    """
    original = "/** first\n     *\n     *     const value = 1;\n     */"
    expected = "/**\n     * first\n     *\n     *     const value = 1;\n     */"
    assert formatter.normalize_block(original, "    ") == expected


def test_crlf_and_empty_blocks_keep_a_stable_layout(formatter: Any) -> None:
    """Existing carriage-return line breaks must not be converted wholesale by a local comment edit.

    Empty comments also use delimiter-only lines and do not generate placeholder body text.
    """
    assert formatter.normalize_block("/** first\r\n * second\r\n */") == (
        "/**\r\n * first\r\n * second\r\n */"
    )
    assert formatter.normalize_block("/** */") == "/**\n *\n */"


@pytest.mark.parametrize(
    "source",
    [
        "return /** annotation */ value;",
        "const value = /** @type {number} */ (1);",
        "/* prettier-ignore */\nconst value = 1;",
        "/* biome-ignore lint/style: deliberate fixture */\nconst value = 1;",
        "const value = import(/* @vite-ignore */ target);",
    ],
)
def test_inline_annotations_and_tool_directives_are_preserved(formatter: Any, source: str) -> None:
    """Inline annotations and tool directives must not change meaning because of uniform documentation layout.

    In particular, no semicolon-triggering line break may be inserted between return and its expression.
    """
    assert formatter.replacements(source, formatter.native_ranges(source)) == []


@pytest.mark.parametrize(
    "source",
    ["return /** explanation */ value;", "const value = 1; /* explanation */"],
)
def test_inline_explanations_are_reported_without_automatic_rewriting(
    formatter: Any, source: str
) -> None:
    """Inline explanations that cannot be wrapped automatically must still be reported as violations.

    The fix list stays empty so a return or preprocessor directive does not change behavior due to inserted line breaks.
    """
    ranges = formatter.native_ranges(source)
    assert len(formatter.inline_violations(source, ranges)) == 1
    assert formatter.replacements(source, ranges) == []


def test_vite_directives_are_exempt_from_inline_relocation(formatter: Any) -> None:
    """Vite's dynamic-import annotation must stay inside the actual import expression for the bundler.

    The format gate must not mistake it for an ordinary explanation and move it or require body edits.
    """
    source = "const value = import(/* @vite-ignore */ target);"
    ranges = formatter.native_ranges(source)
    assert formatter.inline_violations(source, ranges) == []


@pytest.mark.parametrize(
    "literal",
    [
        'const char* value = "\\" /** literal */";',
        'const char* value = R"tag(/** literal */)tag";',
        'const char* value = u8R"tag(/** literal */)tag";',
        'NSString* value = @"/** literal */";',
        'String value = """\n/** literal */\n""";',
    ],
)
def test_native_literals_do_not_become_comments(formatter: Any, literal: str) -> None:
    """Comment samples inside native plain strings, delimited raw strings, and Java text blocks must stay data.

    They must not be scanned as source documentation.
    """
    source = literal + "\n/** real comment */\n"
    spans = formatter.native_ranges(source)
    assert len(spans) == 1
    assert source[spans[0]["offsetCodePoint"] : spans[0]["limitCodePoint"]] == "/** real comment */"


def test_stylesheet_urls_do_not_hide_following_comments(formatter: Any) -> None:
    """Double slashes in stylesheet source are not script line comments.

    After a network address appears, later real block comments must still be recognized rather than skipping
    the entire physical line.
    """
    source = 'a { background: url("https://example.test/path"); } /** real comment */'
    spans = formatter.native_ranges(source, styles=True)
    assert len(spans) == 1


def test_typescript_parser_preserves_templates_regex_and_surrogate_offsets(
    formatter: Any, tmp_path: Path
) -> None:
    """Templates, regexes, and supplementary characters must be distinguished by the official TypeScript bridge.

    Code-point offsets must locate the true block comment accurately while preserving the remaining bytes.
    """
    source = (
        'const face = "😀";\n'
        "const pattern = /\\/\\*\\* literal \\*\\//g;\n"
        "const template = `/** literal */ ${1 + 2}`;\n"
        "/** real comment */\n"
        "export const value = 1;\n"
    )
    (tmp_path / "sample.ts").write_text(source)
    ranges = formatter.comment_ranges(tmp_path, [Path("sample.ts")])
    edits = formatter.replacements(source, ranges["sample.ts"])
    assert len(edits) == 1
    start, end, replacement = edits[0]
    assert source[start:end] == "/** real comment */"
    assert source[:start] + replacement + source[end:] == source.replace(
        "/** real comment */\n", "/**\n * real comment\n */\n"
    )


@pytest.fixture(name="repository")
def repository_fixture(tmp_path: Path) -> Path:
    """Each command acceptance creates a real temporary Git repository to verify file selection and exit codes.

    This avoids simulated enumeration that would prematurely drop generated sources or untracked files.
    """
    subprocess.run(["git", "init", "-q", "--template=", str(tmp_path)], check=True)
    return tmp_path


def _run(root: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    """Invoke the actual command entry point and collect diagnostics and exit status.

    Format checks must not succeed only through direct function calls while ignoring the public command's
    failure semantics.
    """
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT), "--root", str(root), *arguments],
        capture_output=True,
        text=True,
        check=False,
    )


def test_fix_is_idempotent_and_honors_scope(repository: Path) -> None:
    """Fixing applies only to real sources in the selected directory and keeps bytes stable on a second run.

    Other directories and ignored dependencies must not be modified in passing.
    """
    (repository / "selected").mkdir()
    source = repository / "selected/source.java"
    source.write_text("/** actual documentation */\nclass Example {}\n")
    other = repository / "other.java"
    other.write_text("/** other documentation */\nclass Other {}\n")
    (repository / ".gitignore").write_text("node_modules/\n")
    (repository / "node_modules").mkdir()
    dependency = repository / "node_modules/dependency.java"
    dependency.write_text("/** dependency documentation */\nclass Dependency {}\n")
    assert _run(repository, "selected").returncode == 1
    assert _run(repository, "--fix", "selected").returncode == 0
    expected = "/**\n * actual documentation\n */\nclass Example {}\n"
    assert source.read_text() == expected
    assert _run(repository, "--fix", "selected").returncode == 0
    assert source.read_text() == expected
    assert other.read_text() == "/** other documentation */\nclass Other {}\n"
    assert dependency.read_text() == "/** dependency documentation */\nclass Dependency {}\n"
    remaining = _run(repository)
    assert remaining.returncode == 1
    assert "other.java:1:" in remaining.stdout
    assert "dependency.java" not in remaining.stdout


def test_generated_sources_are_checked_but_never_rewritten(repository: Path) -> None:
    """Format problems in generated files must still produce a non-zero exit and not be auto-ignored.

    Explicit fixing must also preserve original bytes and defer to the generator for updates
    to maintain provenance constraints.
    """
    source = repository / "schema.generated.java"
    original = "/** generated documentation */\nclass Generated {}\n"
    source.write_text(original)
    result = _run(repository, "--fix")
    assert result.returncode == 1
    assert "schema.generated.java:1:" in result.stdout
    assert source.read_text() == original


def test_unparseable_native_comment_is_not_reported_as_clean(repository: Path) -> None:
    """An unterminated native comment must make the scan fail explicitly rather than report zero violations.

    Callers can then distinguish sources needing fixes from completed layout.
    """
    (repository / "broken.cc").write_text("/** unterminated")
    result = _run(repository)
    assert result.returncode == 2
    assert "could not parse" in result.stderr


def test_fix_rejects_inline_explanations_and_leaves_code_unchanged(
    repository: Path,
) -> None:
    """When the public fix command encounters a real inline explanation, it must still return a violation status.

    Source bytes are preserved, avoiding a false success report after merely skipping automatic fixing.
    """
    source = repository / "inline.cc"
    original = "int value = 1; /** explanation */\n"
    source.write_text(original)
    result = _run(repository, "--fix")
    assert result.returncode == 1
    assert "inline explanatory block comment requires manual placement" in result.stdout
    assert source.read_text() == original


@pytest.mark.parametrize("extension", [".html", ".go", ".rs", ".swift", ".tpl"])
def test_unsupported_block_languages_fail_explicitly(repository: Path, extension: str) -> None:
    """
    Unsupported languages with block markers and inline HTML scripts must report a specific category.

    The original file is preserved so unverified capability is not treated as successful layout.
    """
    source = repository / ("source" + extension)
    original = "/** documentation marker */\n"
    category = "unsupported source language requires a block-comment parser"
    if extension == ".html":
        original = "<script>" + original + "</script>"
        category = "Unsupported inline script"
    source.write_text(original)
    result = _run(repository, "--fix")
    assert result.returncode == 2
    assert category in result.stderr
    assert source.read_text() == original


def test_mysql_block_format_keeps_optimizer_hint_and_quoted_markers(repository: Path) -> None:
    """Automatic layout fixes only standalone SQL explanations.

    Optimizer hints and the same symbols inside strings still enter database statements as original bytes.
    """
    path = repository / "schema.sql"
    statement = "SELECT /*+ MAX_EXECUTION_TIME(50) */ '/* 字符串 */';\r\n"
    path.write_bytes((statement + "/* 真实说明 */\r\n").encode())
    report = _run(repository, "--fix")
    assert report.returncode == 0, report.stderr
    assert path.read_bytes() == (statement + "/*\r\n * 真实说明\r\n */\r\n").encode()


def test_css_parser_preserves_unquoted_url_and_string_markers(
    formatter: Any, repository: Path
) -> None:
    """Stylesheet layout must consume mature syntax ranges.

    Plain unquoted URLs and pseudo-comments in strings must not be rewritten, and only standalone
    real explanations undergo delimiter fixing.
    """
    source = (
        'a { x: url(https://a/中//path); content: "/*数据😀*/"; }\r\n' + "/** real comment */\r\n"
    )
    path = repository / "sample.css"
    path.write_bytes(source.encode())
    spans = formatter.comment_ranges(repository, [Path("sample.css")])["sample.css"]
    assert [item["text"] for item in spans] == ["/** real comment */"]
    assert _run(repository, "--fix").returncode == 0
    expected = source.replace("/** real comment */", "/**\n * real comment\n */")
    assert path.read_bytes() == expected.encode()
    assert _run(repository, "--fix").returncode == 0
    assert path.read_bytes() == expected.encode()


@pytest.mark.parametrize("source", ['/* valid */ a{x:"hidden_secret}', "/*hidden_secret"])
def test_css_parse_failure_cannot_rewrite_earlier_comments(repository: Path, source: str) -> None:
    """A stylesheet syntax error must abort before any fix is written.

    Even a preceding formattable comment keeps its bytes, and the English diagnostic must not include
    sensitive source markers.
    """
    path = repository / "broken.css"
    path.write_bytes(source.encode())
    result = _run(repository, "--fix")
    assert result.returncode == 2
    assert path.read_bytes() == source.encode()
    assert "hidden_secret" not in result.stderr


def test_css_ambiguous_url_refuses_all_rewrites(repository: Path) -> None:
    """When a marker in an unquoted URL has mature-syntax ambiguity, the fixer must explicitly refuse.

    A preceding ordinary comment must not be rewritten before the range is found untrustworthy.
    """
    source = "/** safe */\na { x: url(foo/*hidden_secret*/bar); }\n"
    path = repository / "ambiguous.css"
    path.write_bytes(source.encode())
    result = _run(repository, "--fix")
    assert result.returncode == 2
    assert "Unsupported CSS comment context" in result.stderr
    assert "hidden_secret" not in result.stderr
    assert path.read_bytes() == source.encode()


@pytest.mark.parametrize(
    ("source", "guard"),
    [
        ("//hidden_secret\\u000a class X {}", "Unsupported Java Unicode escape"),
        ("/*safe*/ /*hidden_secret", None),
        ('class X { String s = """\nhidden_secret', None),
        (
            "class X {}\r/** hidden_secret */\rclass Y {}",
            "Unsupported Java bare carriage return",
        ),
    ],
)
def test_java_fix_rejects_guard_or_syntax_without_any_writes(
    repository: Path, source: str, guard: str | None
) -> None:
    """The fix entry completes all trusted-range checks before writing any file.

    Bad Java cannot trigger a legacy native-scan bypass or rewrite another valid file early.
    """
    good = repository / "a.java"
    good.write_text("/** actual documentation */\nclass X {}\n")
    bad = repository / "z.java"
    bad.write_bytes(source.encode())
    before = {path: path.read_bytes() for path in (good, bad)}
    result = _run(repository, "--fix")
    assert result.returncode == 2
    assert result.stdout == ""
    assert "hidden_secret" not in result.stderr
    if guard is not None:
        assert result.stderr == f'"z.java": {guard}; line 1\n'
    assert {path: path.read_bytes() for path in before} == before


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_java_block_cli_formats_lf_and_crlf(repository: Path, newline: str) -> None:
    """Standalone explanation blocks are actually formatted under both common newline styles.

    This preserves the existing in-block newline kind and the original bytes of adjacent class declarations.
    """
    path = repository / "sample.java"
    path.write_bytes(
        newline.join(["class X {}", "/** documentation", " */", "class Y {}"]).encode()
    )
    result = _run(repository, "--fix")
    assert result.returncode == 0, result.stderr
    assert (
        path.read_bytes()
        == newline.join(["class X {}", "/**", " * documentation", " */", "class Y {}"]).encode()
    )


def test_java_textblock_and_emoji_keep_real_block_only(formatter: Any, tmp_path: Path) -> None:
    """Mature syntax must skip pseudo-comments in text blocks and locate the standalone real block.

    Layout edits may affect only official comments and preserve other source bytes.
    """
    source = 'class X { String s = """\r\n/*literal😀*/\r\n"""; }\r\n/**真实*/'
    (tmp_path / "sample.java").write_bytes(source.encode())
    spans = formatter.comment_ranges(tmp_path, [Path("sample.java")])["sample.java"]
    assert len(spans) == 1
    start, end, replacement = formatter.replacements(source, spans)[0]
    assert source[start:end] == "/**真实*/"
    assert source[:start] + replacement + source[end:] == source.replace(
        "/**真实*/", "/**\n * 真实\n */"
    )


def test_html_block_consumer_checks_mature_ranges_without_writing(
    formatter: types.ModuleType, repository: Path
) -> None:
    """
    Raw ranges of official HTML comments must reach the block consumer.

    The fix entry must fully preserve those boundaries along with the style markers and physical
    newline bytes inside them.
    """
    source = repository / "page.html"
    raw = '<div title="/*数据*/">😀</div><!-- /*真实*/\r\n#* -->'.encode()
    source.write_bytes(raw)
    result = _run(repository, "--fix")
    assert result.returncode == 0, result.stderr
    assert "0 files formatted" in result.stdout
    assert source.read_bytes() == raw
    (span,) = formatter.comment_ranges(repository, [Path("page.html")])["page.html"]
    assert span["text"] == "<!-- /*真实*/\r\n#* -->"
    assert (span["start"], span["end"]) == (1, 2)
    assert raw[span["offsetByte"] : span["limitByte"]] == span["text"].encode()


def test_html_block_consumer_rejects_without_c_marker_or_partial_fix(
    repository: Path,
) -> None:
    """
    An attribute pseudo-comment after a real explanation must trigger the same mature-syntax rejection.

    Even with no slash-star at all, the failure must occur before an earlier file is fixed.
    """
    good = repository / "a.css"
    good.write_bytes(b"/* would format */")
    bad = repository / "z.html"
    raw = b'<!-- valid --><div title="<!--hidden_secret-->"></div>'
    bad.write_bytes(raw)
    result = _run(repository, "--fix")
    assert result.returncode == 2
    assert result.stdout == ""
    assert '"z.html": Unsupported HTML comment context' in result.stderr
    assert "hidden_secret" not in result.stderr
    assert good.read_bytes() == b"/* would format */"
    assert bad.read_bytes() == raw
