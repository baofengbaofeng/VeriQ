"""按固定 MySQL 方言提取原始注释区间，拒绝会改变词法约定的命令和无法验证的原文。

使用冻结的 sqlparse 词法引擎。SQL 文件由生产迁移入口交给 MySQL 另行验证语法。
"""

from collections.abc import Iterator
import importlib
import importlib.metadata
import re

_SQLPARSE_VERSION = "0.6.1"
_UNSUPPORTED_LINE = re.compile(r"\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]")


class MySQLCommentError(ValueError):
    """为词法拒绝保留固定诊断和原始物理行号，错误不会包含查询内容、用户凭据或数据库中的私有值。"""

    def __init__(self, category: str, line: int = 1) -> None:
        super().__init__(category)
        self.line = line


def _tokens(text: str) -> Iterator[tuple[tuple[str, ...], str]]:
    """在独立词法器登记 MySQL 分隔符，复用成熟词法引擎已校验的匹配顺序和定界处理。"""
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


def comment_spans(source: bytes) -> list[tuple[int, int, bytes]]:
    """复核所有词元连续覆盖原文并保存注释字节区间，优化提示按可执行内容留在源码计数中。"""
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
            name = value.strip("`").lower()
            if name == "sql_mode":
                raise MySQLCommentError("Unsupported MySQL lexical mode", line)
            if name in {"delimiter", "source"} and value[0] != "`":
                raise MySQLCommentError("Unsupported MySQL client directive", line)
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
