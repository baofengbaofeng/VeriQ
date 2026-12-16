"""Trusted-comment adapter acceptance calls the pinned mature syntax trees directly and lists string/body boundaries.

It rejects bad syntax and byte positions that cannot map back to the original text.

Synthetic inputs are all data and execute no scripts; version drift and missing packages are injected only at controlled
load boundaries, while actual syntax tests still use the official packages from the service environment.
"""

import hashlib
import importlib
import importlib.metadata
from pathlib import Path
import sys
import types
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))


def _syntax() -> Any:
    """Import the official adapter module lazily so the old implementation produces red tests for missing capability.

    After successful parsing, each range must match the independently declared expected value.
    """
    return importlib.import_module("comment_syntax")


@pytest.mark.parametrize(
    ("language", "source", "expected"),
    [
        ("shell", "#!/bin/sh\nprintf '#数据' #真实", ["#真实"]),
        ("shell", '#!/bin/sh\nx="#数据"\n#真实', ["#真实"]),
        ("shell", "#!/bin/sh\ncat <<EOF\n#数据\nEOF\n#真实", ["#真实"]),
        (
            "shell",
            "#!/bin/sh\ncat <<'EOF'\n#数据 $(echo '#数据')\nEOF\n#真实",
            ["#真实"],
        ),
        ("shell", '#!/bin/sh\ncat <<"EOF"\n#数据\nEOF\n#真实', ["#真实"]),
        ("shell", "#!/bin/sh\ncat <<-EOF\n\t#数据\n\tEOF\n#真实", ["#真实"]),
        (
            "shell",
            "#!/bin/sh\nx=$(cat <<'EOF'\n中😀# $(printf '#数据')\nEOF\n)\n#真实",
            ["#真实"],
        ),
        ("shell", "#!/usr/bin/env bash\nx=${value#prefix}\n#真实", ["#真实"]),
        ("css", 'a { content: "/*数据*/"; } /*真实*/', ["/*真实*/"]),
        ("css", "a { content: '/*数据*/'; } /**真实*/", ["/**真实*/"]),
        ("css", 'a { x: url("https://a/中/*数据*/"); } /*真实*/', ["/*真实*/"]),
        ("css", "a { x: url('https://a/😀/*数据*/'); } /*真实*/", ["/*真实*/"]),
        ("css", "a { x: url(https://a/中//path); } /*真实*/", ["/*真实*/"]),
        ("css", "/*真实*/", ["/*真实*/"]),
        (
            "css",
            "@container sample (max-width: 36rem) { /*真实*/ .x { color: red; } }",
            ["/*真实*/"],
        ),
        ("css", "", []),
        ("shell", "", []),
        ("css", "/* */\n/**/", ["/* */", "/**/"]),
    ],
)
def test_mature_parser_ignores_literal_markers(
    language: str, source: str, expected: list[str]
) -> None:
    """Markers inside quotes, URLs, and various heredocs must stay data.

    Mature syntax trees return only real comments, while the first-line interpreter directive remains code.
    """
    spans = _syntax().comment_ranges(source.encode(), language, "sample")
    assert [span["text"] for span in spans] == expected
    for span in spans:
        assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == span["text"]
        assert source.encode()[span["offsetByte"] : span["limitByte"]] == span["text"].encode()


def test_mysql_comment_coordinates_ignore_strings_names_and_functional_hints() -> None:
    """Check pseudo-comments in MySQL quotes, negative-minus signs, and optimizer hints alike.

    Real double-dash, hash, and block explanations must preserve their original source positions.
    """
    source = (
        'SELECT 9--1, \'含\\\'/*内容*/\', "双""引号#值", `列``名-- 值`; -- 中😀文\r\n'
        "SELECT /*+ MAX_EXECUTION_TIME(50) */ 1#井号说明\r\n"
        "/* 块说明\r\n * 区间正文\r\n */\r\n"
    )
    raw = source.encode()
    spans = _syntax().comment_ranges(raw, "sql", "input.sql")
    assert [span["text"] for span in spans] == [
        "-- 中😀文",
        "#井号说明",
        "/* 块说明\r\n * 区间正文\r\n */",
    ]
    assert [(span["start"], span["end"]) for span in spans] == [(1, 1), (2, 2), (3, 5)]
    for span in spans:
        assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == span["text"]
        assert raw[span["offsetByte"] : span["limitByte"]] == span["text"].encode()


@pytest.mark.parametrize(
    ("source", "category"),
    [
        ("#可信片段\nSELECT '未闭合", "Invalid MySQL lexical input"),
        ("#可信片段\nSELECT `未闭合", "Invalid MySQL lexical input"),
        ("#可信片段\n/* 未闭合", "Invalid MySQL lexical input"),
        ("#可信片段\n/* 不允许 /* 嵌套 */", "Unsupported MySQL nested comment"),
        ("#可信片段\n/*!80413 SET SQL_MODE='' */", "Unsupported MySQL executable comment"),
        ("#可信片段\nSET @@SESSION.`sql_mode` = 'ANSI_QUOTES'", "Unsupported MySQL lexical mode"),
        ("#可信片段\nDELIMITER $$", "Unsupported MySQL client directive"),
        ("#可信片段\nSELECT $$其他方言$$", "Unsupported MySQL lexical input"),
    ],
)
def test_mysql_ambiguous_or_invalid_source_fails_closed(source: str, category: str) -> None:
    """A trailing lexical anomaly must reject the entire file.

    Existing trusted comments must not be returned early, and another database dialect must not swallow business code.
    """
    syntax = _syntax()
    with pytest.raises(syntax.CommentSyntaxError, match=category):
        syntax.comment_ranges(source.encode(), "sql", "input.sql")


def test_mysql_lexer_version_is_checked_before_measuring(monkeypatch: pytest.MonkeyPatch) -> None:
    """When the lexer engine's actual frozen version mismatches, even the simplest SQL comment must be rejected.

    It must not silently switch to guessing or an empty result.
    """
    monkeypatch.setattr(importlib.metadata, "version", lambda _: "0.0.0")
    syntax = _syntax()
    with pytest.raises(syntax.CommentSyntaxError, match="MySQL lexer version mismatch"):
        syntax.comment_ranges(b"# synthetic comment", "sql", "input.sql")


@pytest.mark.parametrize(
    ("source", "language", "expected"),
    [
        ('a{x:"😀";}/*中😀文*/', "css", (12, 26, 9, 16, 1, 1)),
        ("class X {} /*中😀文*/", "java", (11, 25, 11, 18, 1, 1)),
        ("class X {}\r\n/*中😀文*/", "java", (12, 26, 12, 19, 2, 2)),
        ('a{x:"😀";}\r\n/*中😀文*/', "css", (14, 28, 11, 18, 2, 2)),
        ("#!/bin/sh\r\nprintf '😀'; #中😀文", "shell", (26, 37, 23, 27, 2, 2)),
        ("/*中\r\n😀\r\n*/", "css", (0, 15, 0, 10, 1, 3)),
    ],
)
def test_byte_and_codepoint_spans_preserve_crlf_and_eof(
    source: str, language: str, expected: tuple[int, int, int, int, int, int]
) -> None:
    """Byte and code-point coordinates must both point into the original text.

    Carriage-return newlines and supplementary characters must not shift the span, and the end line follows the
    physical line of the last actual character.
    """
    (span,) = _syntax().comment_ranges(source.encode(), language, "sample")
    assert (
        tuple(
            span[key]
            for key in (
                "offsetByte",
                "limitByte",
                "offsetCodePoint",
                "limitCodePoint",
                "start",
                "end",
            )
        )
        == expected
    )


@pytest.mark.parametrize(
    ("language", "source"),
    [
        ("shell", "#!/bin/sh\ncat <<'EOF'\n#hidden_secret"),
        ("shell", "#!/bin/sh\nprintf 'hidden_secret"),
        ("shell", "#!/bin/sh\nif true; then\necho hidden_secret\n"),
        ("css", "/*hidden_secret"),
        ("css", 'a{x:"hidden_secret}'),
        ("css", "/* valid */ a { hidden_secret: ; } }"),
    ],
)
def test_errors_and_missing_nodes_fail_without_partial_ranges(language: str, source: str) -> None:
    """Unclosed bodies, quotes, and missing nodes must reject the whole parse.

    An earlier valid comment must not cause partial success, and diagnostics must not reproduce sensitive markers
    from the input.
    """
    with pytest.raises(ValueError) as caught:
        _syntax().comment_ranges(source.encode(), language, "path\n" + "x" * 300)
    message = str(caught.value)
    assert "hidden_secret" not in message
    assert "\n" not in message
    assert len(message) < 300
    assert "line" in message


def test_invalid_utf8_is_rejected_before_parsing() -> None:
    """Undecodable bytes must be rejected with a bounded English error.

    Replacement characters must not be used to keep computing comment ratios or to leak raw data near the
    decoding failure.
    """
    with pytest.raises(ValueError, match="Invalid UTF-8"):
        _syntax().comment_ranges(b"/*hidden_secret\xff*/", "css", "sample.css")


@pytest.mark.parametrize(
    "package",
    ["tree-sitter", "tree-sitter-bash", "tree-sitter-css", "tree-sitter-java"],
)
def test_exact_version_drift_fails_closed(monkeypatch: pytest.MonkeyPatch, package: str) -> None:
    """Version drift in any frozen parser package must stop the adapter from emitting ranges.

    The test only replaces distribution metadata and does not simulate real syntax trees or comment positions.
    """
    metadata = importlib.import_module("importlib.metadata")
    original = metadata.version
    monkeypatch.setattr(
        metadata, "version", lambda name: "0.0.0" if name == package else original(name)
    )
    with pytest.raises(ValueError, match="Parser version mismatch"):
        _syntax().comment_ranges(b"/* actual */", "css", "sample.css")


@pytest.mark.parametrize("name", ["tree_sitter", "tree_sitter_css", "tree_sitter_java"])
def test_missing_parser_import_fails_closed(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """Failure to load the core or the current language package must be reported explicitly.

    The failure path must not return empty ranges or fall back to another version that happens to exist globally.
    """
    original = importlib.import_module

    def unavailable(module: str, package: str | None = None) -> Any:
        if module == name:
            raise ImportError("hidden_secret")
        return original(module, package)

    monkeypatch.setattr(importlib, "import_module", unavailable)
    with pytest.raises(ValueError, match="Parser dependency unavailable") as caught:
        _syntax().comment_ranges(
            b"/* actual */",
            "java" if name == "tree_sitter_java" else "css",
            "sample.css",
        )
    assert "hidden_secret" not in str(caught.value)


def test_incompatible_core_abi_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    """Reject when the core's declared compatibility range cannot accept the frozen grammar ABI.

    A constructor temporarily accepting it must not hide the fact that the installed environment has drifted.
    """
    core = importlib.import_module("tree_sitter")
    monkeypatch.setattr(core, "LANGUAGE_VERSION", 14)
    with pytest.raises(ValueError, match="Parser ABI mismatch"):
        _syntax().comment_ranges(b"/* actual */", "css", "sample.css")


@pytest.mark.parametrize(
    "spans",
    [
        [(1, 4, b"bad")],
        [(0, 2, b"\xe4\xb8")],
        [(0, 3, b"bad")],
        [(0, 3, "中".encode()), (0, 3, "中".encode())],
        [(0, 99, b"bad")],
    ],
)
def test_invalid_ranges_cannot_mask_source(spans: list[tuple[int, int, bytes]]) -> None:
    """Out-of-bounds, overlapping, intra-code-point, and byte-inconsistent ranges must all be rejected.

    This prevents wrongly parsed coordinates from reaching consumers and masking real code.
    """
    with pytest.raises(ValueError, match="Invalid comment span"):
        _syntax().convert_ranges("中/*文*/".encode(), spans, "sample.css")


@pytest.mark.parametrize(
    "source",
    [
        "a { x: url(foo/*hidden_secret*/bar); } /*safe*/",
        "a { x: URL(foo/*hidden_secret*/bar); }",
        'a { x: url("value" /*hidden_secret*/); }',
        "a { color: /*hidden_secret*/ red; }",
        "a { x: calc(1 /*hidden_secret*/ + 2); }",
    ],
)
def test_css_ambiguous_comment_contexts_fail_closed(source: str) -> None:
    """Mature syntax can still mislabel markers inside unquoted URLs, so only top-level or ordinary blocks are accepted.

    Function and declaration contexts must be rejected explicitly rather than silently increasing the score.
    """
    with pytest.raises(ValueError, match="Unsupported CSS comment context") as caught:
        _syntax().comment_ranges(source.encode(), "css", "ambiguous.css")
    assert "hidden_secret" not in str(caught.value)


def test_css_top_level_and_direct_block_comments_remain_supported() -> None:
    """Conservative context limits must still accept real explanations at the top level and in ordinary rule blocks.

    Parser boundaries must not be masked by disabling the whole stylesheet family or deleting source paths.
    """
    source = "/*top*/ a { /*block*/ color: red; } /*tail*/"
    spans = _syntax().comment_ranges(source.encode(), "css", "sample.css")
    assert [span["text"] for span in spans] == ["/*top*/", "/*block*/", "/*tail*/"]


@pytest.mark.parametrize("newline", ["\r", "\u2028", "\r\n"])
def test_span_lines_follow_consumer_physical_lines(newline: str) -> None:
    """Physical newlines inside style comments must follow the consumer's existing line-splitting definition.

    The syntax tree's line numbers accumulated solely from newline bytes must not be used directly to locate body text.
    """
    (span,) = _syntax().comment_ranges(("/*中" + newline + "😀*/").encode(), "css", "sample.css")
    assert (span["start"], span["end"]) == (1, 2)


def test_shell_crlf_comment_retains_raw_carriage_return() -> None:
    """A script comment node may contain carriage-return characters.

    The adapter must preserve the mature syntax's original bytes and ensure the range still belongs to one
    physical line.
    """
    (span,) = _syntax().comment_ranges("#!/bin/sh\r\n#中😀\r\n".encode(), "shell", "sample.sh")
    assert span["text"] == "#中😀\r"
    assert (span["start"], span["end"]) == (2, 2)


def test_escaped_css_url_is_rejected_without_custom_name_normalization() -> None:
    """An escaped function name can be rejected from the mature tree's comment context without custom normalization.

    Unquoted URL bodies must not be mistaken for trusted explanations or fall back to guessing.
    """
    source = r"a { x: u\72l(foo/*hidden_secret*/bar); }"
    with pytest.raises(ValueError, match="Unsupported CSS comment context") as caught:
        _syntax().comment_ranges(source.encode(), "css", "escaped.css")
    assert "hidden_secret" not in str(caught.value)


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ('class X { String s = """\r\n/*data😀*/\r\n"""; } /*中😀文*/', ["/*中😀文*/"]),
        ('class X { String s = "\\\\U0061"; }\r\n//中😀文', ["//中😀文"]),
        ('class X { String s = "/*data*/"; } //真实', ["//真实"]),
    ],
)
def test_java_mature_ranges_keep_literals_and_original_coordinates(
    source: str, expected: list[str]
) -> None:
    """Official syntax distinguishes pseudo-markers in text blocks and plain quotes.

    Real comments still point accurately to unpreprocessed original coordinates after CRLF and supplementary characters.
    """
    spans = _syntax().comment_ranges(source.encode(), "java", "sample.java")
    assert [span["text"] for span in spans] == expected
    for span in spans:
        assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == span["text"]
        assert source.encode()[span["offsetByte"] : span["limitByte"]] == span["text"].encode()
        assert span["start"] == source[: span["offsetCodePoint"]].count("\n") + 1


@pytest.mark.parametrize(
    "source",
    [
        b"//hidden_secret\\u000a class X {}",
        b"//hidden_secret\\uuuu000a class X {}",
        b'class X { String s = "\\\\u0061"; }',
        b"/*hidden_secret\\uXYZQ*/ class X {}",
        b'class X { String s = """\n\\u0061\n"""; }',
    ],
)
def test_java_raw_unicode_marker_is_rejected_before_parser(
    monkeypatch: pytest.MonkeyPatch, source: bytes
) -> None:
    """Raw lowercase markers must be rejected first regardless of qualification or syntactic position.

    Legal escaped literals also fail conservatively and must not invoke the parser or return partial comments.
    """

    def forbidden(language: str, path: str) -> Any:
        pytest.fail(f"Parser constructed for guarded input: {language}, {path}")

    monkeypatch.setattr(_syntax(), "_parser", forbidden)
    with pytest.raises(ValueError, match="Unsupported Java Unicode escape") as caught:
        _syntax().comment_ranges(source, "java", "sample.java")
    assert "hidden_secret" not in str(caught.value)


@pytest.mark.parametrize(
    "source",
    [
        b"// explanation\rclass X {}",
        b"class X { // explanation\r int field;\n}",
        b'class X { String text = """\nfirst\rsecond\n"""; }',
        b"class X {}\r",
    ],
    ids=["class-after-comment", "field-after-comment", "textblock", "bare-cr-at-eof"],
)
def test_java_bare_cr_rejects_valid_source(source: bytes) -> None:
    """A bare carriage return is a Java line terminator, and untrusted raw input must be rejected wholesale.

    This avoids the mature syntax returning false line-comment ranges that contain real declarations.
    """
    with pytest.raises(ValueError, match="Unsupported Java bare carriage return") as caught:
        _syntax().comment_ranges(source, "java", "sample.java")
    assert str(caught.value) == '"sample.java": Unsupported Java bare carriage return; line 1'


def test_java_bare_cr_is_rejected_before_parser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A full CRLF must not mask a bare carriage return appearing later in the same file.

    Such mixed input must be rejected before any syntax parser is constructed.
    """

    def forbidden(language: str, path: str) -> Any:
        pytest.fail(f"Parser constructed for guarded input: {language}, {path}")

    monkeypatch.setattr(_syntax(), "_parser", forbidden)
    with pytest.raises(ValueError, match="Unsupported Java bare carriage return"):
        _syntax().comment_ranges(b"// first\r\n// second\rclass X {}", "java", "sample.java")


@pytest.mark.parametrize(
    "source",
    [
        '/* valid */ class X { String s = """\nhidden_secret',
        "/* valid */ /*hidden_secret",
    ],
)
def test_java_malformed_tree_never_returns_partial_spans(source: str) -> None:
    """An unclosed text block or block comment after a real comment was found still fails the whole result.

    Mature-tree recovery must not hand bad input to ratio and layout consumers.
    """
    with pytest.raises(ValueError) as caught:
        _syntax().comment_ranges(source.encode(), "java", "sample.java")
    assert "hidden_secret" not in str(caught.value)


@pytest.mark.parametrize("language,abi", [("java", 14), ("shell", 15), ("css", 15)])
def test_exact_language_abi_is_enforced(
    monkeypatch: pytest.MonkeyPatch, language: str, abi: int
) -> None:
    """Each official parser family must load the exact audited grammar version.

    Other ABIs still within the core's compatibility range must not be accepted as the same frozen grammar.
    """
    core = importlib.import_module("tree_sitter")
    grammar = importlib.import_module(_syntax().GRAMMARS[language])
    assert core.Language(grammar.language()).abi_version == abi
    actual = b"#actual" if language == "shell" else b"/*actual*/"
    assert len(_syntax().comment_ranges(actual, language, "sample")) == 1
    original = core.Language
    other = importlib.import_module("tree_sitter_css" if language == "java" else "tree_sitter_java")
    monkeypatch.setattr(core, "Language", lambda capsule: original(other.language()))
    with pytest.raises(ValueError, match="Parser ABI mismatch"):
        _syntax().comment_ranges(b"/*actual*/", language, "sample")


@pytest.mark.parametrize(
    "name,count",
    [
        ("FixtureController", 13),
        ("FixtureStore", 14),
        ("IdentityFilter", 3),
        ("VeriqExample", 2),
    ],
)
def test_all_actual_java_paths_use_qualified_mature_ranges(name: str, count: int) -> None:
    """Four real business fixtures keep original bytes, and mature syntax yields the observed real comment count.

    This only verifies the bounded support domain and does not execute or compile any Java.
    """
    path = Path("fixtures/integration/spring-boot-2.3.1/src/main/java/dev/veriq/example") / (
        name + ".java"
    )
    assert (
        len(_syntax().comment_ranges((ROOT / path).read_bytes(), "java", path.as_posix())) == count
    )


def test_java_missing_distribution_metadata_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An importable grammar module cannot substitute for official distribution metadata.

    When the fixed Java package identity is missing, ranges must be rejected rather than falling back to available code.
    """
    metadata = importlib.import_module("importlib.metadata")
    original = metadata.version

    def unavailable(name: str) -> str:
        if name == "tree-sitter-java":
            raise metadata.PackageNotFoundError(name)
        return str(original(name))

    monkeypatch.setattr(metadata, "version", unavailable)
    with pytest.raises(ValueError, match="Parser dependency unavailable"):
        _syntax().comment_ranges(b"/*actual*/", "java", "sample.java")


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (
            '<div title="/*伪😀*/"></div><!--真实😀-->',
            (31, 48, 26, 36, 1, 1, "<!--真实😀-->"),
        ),
        (
            '<ul>\r\n<li>甲<li>乙</ul><br><img src="/x">😀<!--真实\r\n😀-->',
            (47, 66, 40, 52, 2, 3, "<!--真实\r\n😀-->"),
        ),
        (
            '<script src="./x.js">\r\n \t</script><!--真实-->',
            (34, 47, 34, 43, 2, 2, "<!--真实-->"),
        ),
    ],
)
def test_html_ranges_keep_raw_bytes_and_allow_void_and_implicit_closure(
    source: str, expected: tuple[int, int, int, int, int, int, str]
) -> None:
    """
    Style literals inside ordinary attributes produce no comments.

    Pages with empty script bodies and optional end tags can still return exact bytes and physical line boundaries.
    """
    raw = source.encode()
    (span,) = _syntax().comment_ranges(raw, "html", "sample.html")
    assert (
        span["offsetByte"],
        span["limitByte"],
        span["offsetCodePoint"],
        span["limitCodePoint"],
        span["start"],
        span["end"],
        span["text"],
    ) == expected
    assert raw[span["offsetByte"] : span["limitByte"]] == span["text"].encode()
    assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == span["text"]


@pytest.mark.parametrize(
    "script",
    [
        "<script SRC=/assets/App.js TYPE=module async defer nomodule></script>",
        '<script src="../guide.js"></script>',
        '<script src="../index.js" defer></script>',
        '<script src="./x.js" type="" crossorigin="anonymous" integrity="sha256-data"></script>',
        '<script src="/x.js" type="text/javascript" referrerpolicy="no-referrer"></script>',
        '<script src="/x.js" type="application/javascript">\f</script>',
    ],
)
def test_html_allows_only_the_documented_external_script_variants(script: str) -> None:
    """
    Explicitly allowed classic-script and module attributes are kept only as page code.

    Source references are not executed, and real comments after an external script still pass qualification.
    """
    source = "<title>标题 &amp; 值</title>" + script + "<p><!--真说明--></p>"
    (span,) = _syntax().comment_ranges(source.encode(), "html", "sample.html")
    assert span["text"] == "<!--真说明-->"
    assert source[span["offsetCodePoint"] : span["limitCodePoint"]] == "<!--真说明-->"


@pytest.mark.parametrize(
    ("markup", "category"),
    [
        (
            '<div title="<!--hidden_secret-->"></div>',
            "Unsupported HTML comment context",
        ),
        (
            "<div title='<!--hidden_secret-->'></div>",
            "Unsupported HTML comment context",
        ),
        (
            '<!DOCTYPE html SYSTEM "<!--hidden_secret-->">',
            "Unsupported HTML doctype|Syntax ERROR",
        ),
        (
            '<script>const x="<!--hidden_secret-->";/*JS*/</script>',
            "Unsupported inline script",
        ),
        (
            '<script src="/x.js"><!--hidden_secret--></script>',
            "Unsupported inline script",
        ),
        (
            '<style>a{content:"<!--hidden_secret-->";/*CSS*/}</style>',
            "Unsupported HTML element",
        ),
        (
            '<script type="application/unknown" src="/x.js"></script>',
            "Unsupported script type",
        ),
        (
            '<script type="application/json" src="/x.js"></script>',
            "Unsupported script type",
        ),
        ('<script type="MODULE " src="/x.js"></script>', "Unsupported script type"),
        (
            '<script type="module" href="/x.js"></script>',
            "Unsupported script attribute",
        ),
        ('<script src="/x.js" href="/y.js"></script>', "Unsupported script attribute"),
        ('<script src="/x.js" ATTR="value"></script>', "Unsupported script attribute"),
        ('<script src="/x.js" SRC="/y.js"></script>', "Duplicate script attribute"),
        ('<script src="/x.js" defer DEFER></script>', "Duplicate script attribute"),
        ('<script src=""></script>', "Unsupported external script src spelling"),
        ("<script src></script>", "Unsupported external script src spelling"),
        (
            '<script src="/x&#46;js"></script>',
            "Unsupported external script src spelling",
        ),
        (
            '<script src="/x\\y.js"></script>',
            "Unsupported external script src spelling",
        ),
        (
            '<script src="//example.invalid/x.js"></script>',
            "Unsupported external script src spelling",
        ),
        (
            '<script src="https://example.invalid/x.js"></script>',
            "Unsupported external script src spelling",
        ),
        ('<script src="x.js"></script>', "Unsupported external script src spelling"),
        ('<script src="../../x.js"></script>', "Unsupported external script src spelling"),
        ('<script src="../assets/../x.js"></script>', "Unsupported external script src spelling"),
        ('<script src="/x y.js"></script>', "Unsupported external script src spelling"),
        (
            '<script src="/中文.js"></script>',
            "Unsupported external script src spelling",
        ),
        ('<script src="/x.js">\u00a0</script>', "Unsupported inline script"),
        (
            '<script src="/x.js" data-x="<!--hidden_secret-->"></script>',
            "Unsupported HTML comment context",
        ),
        ("<title><!--hidden_secret--></title>", "Unsupported title RCDATA"),
        ("<title><b>hidden_secret</b></title>", "Unsupported title RCDATA"),
        ("<title/><!--hidden_secret-->", "Unsupported title RCDATA"),
        ("< div><!--hidden_secret--></ div>", "Unsupported HTML tag boundary"),
        ("<script\vsrc=/x.js></script>", "Unsupported HTML tag boundary"),
        (
            "<script src=/x.js></script\v><!--hidden_secret-->",
            "Unsupported HTML tag boundary",
        ),
        ('<div style="color:red"></div>', "Unsupported HTML attribute"),
        ("<textarea><!--hidden_secret--></textarea>", "Unsupported HTML element"),
        ("<xmp><!--hidden_secret--></xmp>", "Unsupported HTML element"),
        ("<iframe><!--hidden_secret--></iframe>", "Unsupported HTML element"),
        (
            '<iframe sandbox="allow-scripts"><!--hidden_secret--></iframe>',
            "Unsupported HTML element",
        ),
        (
            '<iframe sandbox="allow-scripts" src="/article.html"></iframe>',
            "Unsupported HTML element",
        ),
        ('<iframe sandbox="allow-scripts allow-same-origin"></iframe>', "Unsupported HTML element"),
        ('<iframe sandbox="" sandbox="allow-scripts"></iframe>', "Duplicate iframe attribute"),
        ("<noembed><!--hidden_secret--></noembed>", "Unsupported HTML element"),
        ("<noframes><!--hidden_secret--></noframes>", "Unsupported HTML element"),
        ("<plaintext><!--hidden_secret--></plaintext>", "Unsupported HTML element"),
        ("<noscript><!--hidden_secret--></noscript>", "Unsupported HTML element"),
        ("<template><!--hidden_secret--></template>", "Unsupported HTML element"),
        ("<svg><!--hidden_secret--></svg>", "Unsupported HTML element"),
        ("<math><!--hidden_secret--></math>", "Unsupported HTML element"),
        ("<unknown-raw><!--hidden_secret--></unknown-raw>", "Unsupported HTML element"),
        (
            "<svg:svg><!--hidden_secret--></svg:svg>",
            "Unsupported HTML element|Syntax ERROR",
        ),
        ("<未知>hidden_secret</未知>", "Unsupported HTML element|Syntax ERROR"),
        ('<button ONCLICK="hidden_secret()">x</button>', "Unsupported HTML attribute"),
        ('<div srcdoc="hidden_secret"></div>', "Unsupported HTML attribute"),
        ('<div xmlns:x="hidden_secret"></div>', "Unsupported HTML attribute"),
        ('<div 属性="hidden_secret"></div>', "Unsupported HTML attribute|Syntax ERROR"),
        ("<div>{{hidden_secret}}</div>", "Unsupported HTML template marker"),
        ("<p>{% hidden_secret %}</p>", "Unsupported HTML template marker"),
        ("<p><% hidden_secret %></p>", "Unsupported HTML template marker"),
        ("<p><?hidden_secret?></p>", "Unsupported HTML template marker"),
        ("<p>${hidden_secret}</p>", "Unsupported HTML template marker"),
        ("<!-->hidden_secret-->", "Unsupported HTML comment delimiter|Syntax ERROR"),
        (
            "<!--hidden_secret--!> still-data -->",
            "Unsupported HTML comment delimiter|Syntax ERROR",
        ),
        (
            "<!-- outer <!--hidden_secret-->",
            "Unsupported HTML comment delimiter|Syntax ERROR",
        ),
    ],
)
def test_html_unqualified_context_cannot_return_earlier_comment(markup: str, category: str) -> None:
    """When mature syntax mislabels an attribute or input lands in an embedded context.

    The whole document must be rejected.

    An earlier real explanation must not be delivered as a partial result or appear in the error.
    """
    with pytest.raises(ValueError, match=category) as caught:
        _syntax().comment_ranges(("<!--真实-->" + markup).encode(), "html", "sample.html")
    assert str(caught.value).startswith('"sample.html": ')
    assert "hidden_secret" not in str(caught.value)


@pytest.mark.parametrize(
    ("source", "category"),
    [
        (b"<!-- valid --><p>\xff</p>", "Invalid UTF-8"),
        (b"<!-- valid --><div><!--hidden_secret", "Syntax ERROR|Missing syntax node"),
        (
            b'<!-- valid --><div title="hidden_secret>',
            "Syntax ERROR|Missing syntax node",
        ),
        (b'<!-- valid --><script type="module" src="/x.js">', "Syntax ERROR"),
        (b'<!-- valid --><script src="/x.js"> </script', "Missing syntax node"),
        (
            b'<!-- valid --><script src="/x.js"/>',
            "Unsupported script boundary|Syntax ERROR",
        ),
    ],
)
def test_html_whole_tree_errors_reject_even_a_valid_prefix(source: bytes, category: str) -> None:
    """
    Bad bytes and unclosed comments, quotes, or scripts must be rejected with a named error.

    A real comment found during syntax recovery must not become a partial numerator for ratio consumers.
    """
    with pytest.raises(ValueError, match=category) as caught:
        _syntax().comment_ranges(source, "html", "malformed.html")
    assert "hidden_secret" not in str(caught.value)


@pytest.mark.parametrize("fault", ["missing-metadata", "version", "missing-import", "abi"])
def test_html_parser_dependency_faults_are_named(
    monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    """
    Pinned package metadata, imports, and the exact grammar ABI are independent admission conditions.

    Controlled faults propagate through the real interface and do not fall back to another installed grammar.
    """
    metadata = importlib.import_module("importlib.metadata")
    core = importlib.import_module("tree_sitter")
    css = importlib.import_module("tree_sitter_css")
    original_version = metadata.version
    original_import = importlib.import_module
    original_language = core.Language

    def version(name: str) -> str:
        """
        Simulate progressively failing metadata only for the target distribution package.

        Existing dependencies keep using the real query, ensuring the failure is triggered by the new language's own
        admission condition.
        """
        if name == "tree-sitter-html":
            if fault == "missing-metadata":
                raise metadata.PackageNotFoundError(name)
            if fault == "version":
                return "0.0.0"
        return str(original_version(name))

    def load(name: str, package: str | None = None) -> types.ModuleType:
        """
        Inject an unavailable exception only when loading the target grammar.

        Other modules and real metadata are preserved, verifying that diagnostics do not output source content from
        third-party exceptions.
        """
        if name == "tree_sitter_html" and fault == "missing-import":
            raise ImportError("hidden_secret")
        return original_import(name, package)

    def wrong_language(capsule: object) -> object:
        """
        Use the compatible ABI of the actual stylesheet grammar to simulate a wrong grammar capsule.

        This checks that a correct version cannot bypass verification of the exact language ABI.
        """
        # The fault double always supplies the stylesheet grammar to verify the exact-version check,
        # so it need not read the correct grammar capsule that should be passed to the core.
        del capsule
        return original_language(css.language())

    monkeypatch.setattr(metadata, "version", version)
    monkeypatch.setattr(importlib, "import_module", load)
    if fault == "abi":
        monkeypatch.setattr(core, "Language", wrong_language)
    expected = {
        "missing-metadata": "Parser dependency unavailable",
        "version": "Parser version mismatch",
        "missing-import": "Parser dependency unavailable",
        "abi": "Parser ABI mismatch",
    }
    with pytest.raises(ValueError, match=expected[fault]) as caught:
        _syntax().comment_ranges(b"<!-- valid -->", "html", "sample.html")
    assert "hidden_secret" not in str(caught.value)


def test_tracked_html_preserves_guide_comment_ranges_and_known_fixture_digests() -> None:
    """
    Check live entry points structurally. Only test fixtures are bound to exact bytes.
    """
    expected = {
        "apps/desktop/tests/renderer-feedback.html": (
            "bdd503b71e0f262d07b8bcb3e1727ce87b118f7479444d573911e3b2d549ead2"
        ),
        "apps/web/tests/agent-strict-fixture.html": (
            "d7a8c188fddbc1f6e9a721ccb0889cdd140a77c37a8809a1ebf0e38084f8868d"
        ),
        "apps/web/tests/desktop-notifications-fixture.html": (
            "72b3ff7d9fe626e3efd11c1760277de542fa1ae75600c6cb1961deb935269ec4"
        ),
        "apps/web/tests/identity-strict-fixture.html": (
            "73b19cb6c847410b6bfe8a122e7c8627f409f166d2f212586c33eddb0636196f"
        ),
        "apps/web/tests/interaction-fixture.html": "dc64c3ddc545fc17404716ca3f1c925caaa99356c02c2970117a50c9397ffd7e",
        "apps/web/tests/workspace-form-bridge-fixture.html": (
            "faf7a08e494994ffc7e739c12dd968fc1e7351cb969f730d1b5717c2ce17b836"
        ),
        "fixtures/demo-app/index.html": "a18e94a56ac8757946e458abb46686b0dee08729d9dfd46de5417faea80e3d22",
    }
    inventory = importlib.import_module("source_inventory").inventory(ROOT)
    actual = {entry["path"].as_posix() for entry in inventory if entry["language"] == "html"}
    guide_paths = {name for name in actual if name.startswith("guides/")}
    entry_points = {"apps/desktop/src/renderer/index.html", "apps/web/index.html", "index.html"}
    assert actual - guide_paths == expected.keys() | entry_points
    assert "guides/browser/account.html" in guide_paths
    syntax = _syntax()
    for name in sorted(guide_paths):
        raw = (ROOT / name).read_bytes()
        parsed = syntax.comment_ranges(raw, "html", name)
        for span in parsed:
            assert raw[span["offsetByte"] : span["limitByte"]] == span["text"].encode()
    for name in sorted(entry_points):
        raw = (ROOT / name).read_bytes()
        assert b"<html" in raw.lower() and b"</html>" in raw.lower()
        assert syntax.comment_ranges(raw, "html", name) == []
    for name, digest in expected.items():
        raw = (ROOT / name).read_bytes()
        assert raw and hashlib.sha256(raw).hexdigest() == digest
        assert syntax.comment_ranges(raw, "html", name) == []


def test_html_root_error_flag_prevents_partial_ranges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Even when all existing child nodes are verifiable, the full syntax tree's error flag still blocks the result.

    The fault double changes only the root state that individual nodes cannot explain.
    """
    syntax = _syntax()
    core = importlib.import_module("tree_sitter")
    grammar = importlib.import_module("tree_sitter_html")
    parser = core.Parser(core.Language(grammar.language()))
    source = b"<!-- valid --><p>outside</p>"
    root = parser.parse(source).root_node
    assert not root.has_error
    flagged_root = types.SimpleNamespace(
        children=root.children,
        has_error=True,
        is_error=root.is_error,
        is_missing=root.is_missing,
        start_point=root.start_point,
    )

    def flagged_parser(language: str, path: str) -> types.SimpleNamespace:
        """
        Keep the real tree and its full child list, simulating only the grammar layer's top-level error state.

        This verifies the detector does not treat readable ranges as syntax success.
        """
        # The double reuses real nodes from the fixed language and path, overriding only the root error flag,
        # so it need not use the arguments to reselect a parser.
        del language, path

        def parse(raw: bytes) -> types.SimpleNamespace:
            """
            Raw bytes of the fixed fixture must stay identical.

            The wrapper overrides only the syntax tree's error flag and hands real nodes to the shared traversal.
            """
            assert raw == source
            return types.SimpleNamespace(root_node=flagged_root)

        return types.SimpleNamespace(parse=parse)

    monkeypatch.setattr(syntax, "_parser", flagged_parser)
    with pytest.raises(ValueError, match="Syntax error"):
        syntax.comment_ranges(source, "html", "sample.html")


def test_inline_svg_only_accepts_static_icon_markup() -> None:
    """SVG icons may contain paths, but never hide comments or switch back into an HTML context."""
    parse = _syntax().comment_ranges
    assert parse(b'<svg><g><path d="M0 0"/></g></svg>', "html", "icon.html") == []
    for body in (b"<path/>", b"<svg><g><!--x--></g></svg>", b"<svg><title>test</title></svg>"):
        with pytest.raises(ValueError):
            parse(body, "html", "icon.html")
