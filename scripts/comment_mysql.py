"""Extract raw comment ranges under the fixed MySQL dialect and reject unverifiable lexical input.

Commands that would change lexical conventions are rejected. The module uses the frozen sqlparse lexical engine, while
the production migration entry point hands SQL files to MySQL for separate syntax verification.
"""

from collections.abc import Iterator
import importlib
import importlib.metadata
import re

_SQLPARSE_VERSION = "0.6.1"
_UNSUPPORTED_LINE = re.compile(r"\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]")


class MySQLCommentError(ValueError):
    """Preserve fixed diagnostics and physical line numbers for lexical rejection without exposing private data.

    Errors never contain query content, user credentials, or private values from the database.
    """

    def __init__(self, category: str, line: int = 1) -> None:
        super().__init__(category)
        self.line = line


def _tokens(text: str) -> Iterator[tuple[tuple[str, ...], str]]:
    """Register MySQL delimiters in a standalone lexer and reuse validated matching and delimiting."""
    try:
        if importlib.metadata.version("sqlparse") != _SQLPARSE_VERSION:
            raise MySQLCommentError("MySQL lexer version mismatch")
        parser = importlib.import_module("sqlparse.lexer")
    except (ImportError, importlib.metadata.PackageNotFoundError):
        raise MySQLCommentError("MySQL lexer dependency unavailable") from None

    tokens = parser.tokens
    lexer = parser.Lexer()
    lexer.clear()
    lexer.set_SQL_REGEX(
        [
            (r"(?:#|--(?=[ \t\r\n]))[^\r\n]*", tokens.Comment.Single),
            (r"'(?>''|\\[\s\S]|[^'\\]+)*'", tokens.String.Single),
            (r'"(?>""|\\[\s\S]|[^"\\]+)*"', tokens.String.Double),
            (r"`(?>``|[^`]+)*`", tokens.Name),
            (r"[ \t\r\n]+", tokens.Whitespace),
            (r"[a-zA-Z_0-9$\u0080-\uffff]+", tokens.Name),
            (r"[!%&*+,\-./:;<=>?@^|~(){}]", tokens.Punctuation),
        ]
    )
    yield from lexer.get_tokens(text)


def _validate_name(value: str, line: int) -> None:
    """Reject client directives and lexical-mode changes before counting SQL comments."""
    name = value.strip("`").lower()
    if name == "sql_mode":
        raise MySQLCommentError("Unsupported MySQL lexical mode", line)
    if name in {"delimiter", "source"} and value[0] != "`":
        raise MySQLCommentError("Unsupported MySQL client directive", line)


def comment_spans(source: bytes) -> list[tuple[int, int, bytes]]:
    """Verify contiguous token coverage and save comment byte ranges, counting optimizer hints as executable content."""
    try:
        text = source.decode("utf-8")
    except UnicodeDecodeError:
        raise MySQLCommentError("Invalid UTF-8") from None
    if unsupported := _UNSUPPORTED_LINE.search(text):
        line = text.count("\n", 0, unsupported.start()) + 1
        raise MySQLCommentError("Unsupported MySQL line terminator or control character", line)

    spans = []
    offset, point, line = 0, 0, 1
    for token, value in _tokens(text):
        raw = value.encode("utf-8")
        limit = offset + len(raw)
        if not raw or source[offset:limit] != raw:
            raise MySQLCommentError("Invalid MySQL token span", line)
        if token[:1] == ("Comment",):
            if value.startswith("/*!"):
                raise MySQLCommentError("Unsupported MySQL executable comment", line)
            if value.startswith("/*") and "/*" in value[2:-2]:
                raise MySQLCommentError("Unsupported MySQL nested comment", line)
            if not value.startswith("/*+"):
                spans.append((offset, limit, raw))
        elif token == ("Name",):
            _validate_name(value, line)
        elif token == ("Literal",) and value.startswith("$"):
            raise MySQLCommentError("Unsupported MySQL lexical input", line)
        elif token == ("Error",) or text.startswith("/*", point):
            raise MySQLCommentError("Invalid MySQL lexical input", line)
        offset = limit
        point += len(value)
        line += value.count("\n")
    if offset != len(source):
        raise MySQLCommentError("Invalid MySQL token coverage", line)
    return spans
