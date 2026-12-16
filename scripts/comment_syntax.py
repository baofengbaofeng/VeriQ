"""Trusted comment adapters consume real ranges from fixed syntax trees and reject any uncertain result.

They preserve original bytes and newlines. Optional parser packages load only for an explicitly requested language;
inventory and display-width checks do not need these dependencies and never execute input or download grammars
automatically.
"""

from bisect import bisect_right
import collections.abc
import importlib
import importlib.metadata
import json
import re
from typing import TYPE_CHECKING, TypedDict, cast

from comment_mysql import MySQLCommentError, comment_spans as mysql_spans
from comment_powershell import PowerShellError, comment_spans as powershell_spans

if TYPE_CHECKING:
    from tree_sitter import Node, Parser, Tree

VERSIONS = {
    "tree-sitter": "0.26.1",
    "tree-sitter-bash": "0.25.1",
    "tree-sitter-css": "0.25.0",
    "tree-sitter-java": "0.23.5",
}
GRAMMARS = {
    "shell": "tree_sitter_bash",
    "css": "tree_sitter_css",
    "java": "tree_sitter_java",
    "html": "tree_sitter_html",
}
GRAMMAR_ABIS = {"shell": 15, "css": 15, "java": 14, "html": 14}
COMMENT_KINDS = {
    "shell": {"comment"},
    "css": {"comment"},
    "java": {"line_comment", "block_comment"},
}
HTML_WHITESPACE = b" \t\r\n\f"
HTML_TEMPLATE_MARKERS = (
    b"{{",
    b"}}",
    b"{%",
    b"%}",
    b"<%",
    b"%>",
    b"<?",
    b"?>",
    b"${",
    b"<#",
    b"[#",
)
HTML_ELEMENTS = frozenset(
    b"a abbr address area article aside audio b bdi bdo blockquote body br button canvas caption "
    b"cite code col colgroup data datalist dd del details dfn dialog div dl dt em fieldset "
    b"figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input "
    b"ins kbd label legend li link main map mark menu meta meter nav ol optgroup option output "
    b"p picture pre progress q rp rt ruby s samp script section select small source span strong "
    b"sub summary sup table tbody td th thead time title tr track u ul var video wbr".split()
)
HTML_TAG_NODES = {"start_tag", "end_tag", "self_closing_tag"}
HTML_NODES = HTML_TAG_NODES | {
    "attribute",
    "attribute_name",
    "attribute_value",
    "comment",
    "doctype",
    "document",
    "element",
    "entity",
    "quoted_attribute_value",
    "raw_text",
    "script_element",
    "style_element",
    "tag_name",
    "text",
}
HTML_SCRIPT_ATTRIBUTES = {
    b"src",
    b"type",
    b"async",
    b"defer",
    b"nomodule",
    b"integrity",
    b"crossorigin",
    b"referrerpolicy",
}
HTML_SCRIPT_TYPES = {b"", b"module", b"text/javascript", b"application/javascript"}
HTML_SCRIPT_SRC = re.compile(rb"(?:/|\./|\.\./)[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*")


class CommentSyntaxError(ValueError):
    """Use bounded errors when parsing environment, source, or coordinates fail the trusted-range contract.

    Callers must not interpret an exception as no comments or continue with a partial report.
    """


def _failure(path: str, category: str, line: int = 1) -> CommentSyntaxError:
    """Keep diagnostics to truncated escaped paths, fixed English categories, and line numbers.

    Source code or sensitive strings from third-party exceptions must not reach command logs.
    """
    name = json.dumps(path, ensure_ascii=True)
    if len(name) > 180:
        name = name[:176] + '..."'
    return CommentSyntaxError(f"{name}: {category}; line {line}")


def _parser(language: str, path: str) -> "Parser":
    """Verify the frozen version and load a language only when its adapter is actually needed.

    A parser can be created only when the core compatibility range and grammar ABI match the audited environment.
    """
    try:
        versions = VERSIONS | ({"tree-sitter-html": "0.23.2"} if language == "html" else {})
        for package, version in versions.items():
            if importlib.metadata.version(package) != version:
                raise _failure(path, "Parser version mismatch")
        core = importlib.import_module("tree_sitter")
        grammar = importlib.import_module(GRAMMARS[language])
    except (ImportError, importlib.metadata.PackageNotFoundError):
        raise _failure(path, "Parser dependency unavailable") from None
    try:
        syntax = core.Language(grammar.language())
        if (
            (core.MIN_COMPATIBLE_LANGUAGE_VERSION, core.LANGUAGE_VERSION) != (13, 15)
            or syntax.abi_version != GRAMMAR_ABIS[language]
            or not core.MIN_COMPATIBLE_LANGUAGE_VERSION
            <= syntax.abi_version
            <= core.LANGUAGE_VERSION
        ):
            raise _failure(path, "Parser ABI mismatch")
        return cast("Parser", core.Parser(syntax))
    except (TypeError, ValueError) as error:
        if isinstance(error, CommentSyntaxError):
            raise
        raise _failure(path, "Parser ABI mismatch") from None


class CommentTextRange(TypedDict):
    """Keep original text and its code point and physical-line coordinates."""

    offsetCodePoint: int
    limitCodePoint: int
    start: int
    end: int
    text: str


class CommentRange(CommentTextRange):
    """Keep raw byte offsets alongside the coordinates used by comment consumers."""

    offsetByte: int
    limitByte: int


def _source_coordinates(source: bytes, path: str) -> tuple[str, dict[int, int], list[int]]:
    """Build code point boundaries and physical line ends from the unnormalized original text.

    This matches consumers' existing line definitions instead of relying on syntax-tree line numbers that count only
    newline bytes.
    """
    try:
        text = source.decode("utf-8")
    except UnicodeDecodeError:
        raise _failure(path, "Invalid UTF-8") from None
    boundaries = {0: 0}
    byte_offset = 0
    for point, character in enumerate(text, 1):
        byte_offset += len(character.encode("utf-8"))
        boundaries[byte_offset] = point
    line_ends = []
    point_offset = 0
    for line in text.splitlines(keepends=True):
        point_offset += len(line)
        line_ends.append(point_offset)
    return text, boundaries, line_ends


def convert_ranges(
    source: bytes, spans: list[tuple[int, int, bytes]], path: str
) -> list[CommentRange]:
    """Validate complete UTF8 and every comment span before mapping code points and physical lines.

    Boundary, order, and original-text checks all run first, and any failure returns no partial result.
    """
    text, boundaries, line_ends = _source_coordinates(source, path)
    result: list[CommentRange] = []
    previous = 0
    for start, end, raw in spans:
        if (
            not previous <= start < end <= len(source)
            or start not in boundaries
            or end not in boundaries
            or source[start:end] != raw
        ):
            raise _failure(path, "Invalid comment span")
        offset, limit = boundaries[start], boundaries[end]
        result.append(
            {
                "offsetByte": start,
                "limitByte": end,
                "offsetCodePoint": offset,
                "limitCodePoint": limit,
                "start": bisect_right(line_ends, offset) + 1,
                "end": bisect_right(line_ends, limit - 1) + 1,
                "text": text[offset:limit],
            }
        )
        previous = end
    return result


def _check_css_context(node: "Node", path: str) -> None:
    """Accept only direct stylesheet or block children and reject any function-argument ancestor for CSS comments.

    CSS syntax can mislabel unquoted URL bodies as comments, which this restricted context prevents.
    """
    parent = node.parent
    if parent is None or parent.type not in {"stylesheet", "block"}:
        raise _failure(path, "Unsupported CSS comment context", node.start_point.row + 1)
    while parent is not None:
        if parent.type in {"call_expression", "arguments"}:
            raise _failure(path, "Unsupported CSS comment context", node.start_point.row + 1)
        parent = parent.parent


def _checked_nodes(root: "Node", path: str) -> collections.abc.Iterator["Node"]:
    """
    Traverse all syntax nodes in source order and verify root state at the end of traversal.

    Errors or missing nodes left by syntax recovery must not yield any trusted result.

    Yields:
        Syntax nodes verified in source order; the root state is also checked during full consumption.
    """
    pending = [root]
    while pending:
        node = pending.pop()
        if node.is_missing or node.is_error:
            category = "Missing syntax node" if node.is_missing else "Syntax ERROR"
            raise _failure(path, category, node.start_point.row + 1)
        yield node
        pending.extend(reversed(node.children))
    if root.has_error:
        raise _failure(path, "Syntax error", root.start_point.row + 1)


def _html_comment_span(node: "Node", path: str) -> tuple[int, int, bytes]:
    """
    Require both the direct parent and raw boundaries to fit the restricted domain for HTML comments.

    Pseudo-comments inside attribute values may be marked as real nodes by mature grammars, so both checks must pass
    before generic coordinate conversion.
    """
    line = node.start_point.row + 1
    parent = node.parent
    if parent is None or parent.type not in {"document", "element"}:
        raise _failure(path, "Unsupported HTML comment context", line)
    raw = node.text
    if raw is None or not raw.startswith(b"<!--") or not raw.endswith(b"-->"):
        raise _failure(path, "Unsupported HTML comment delimiter", line)
    body = raw[4:-3]
    if (
        len(raw) < 7
        or body.startswith((b">", b"->"))
        or body.endswith(b"<!-")
        or any(marker in body for marker in (b"<!--", b"-->", b"--!>"))
    ):
        raise _failure(path, "Unsupported HTML comment delimiter", line)
    return node.start_byte, node.end_byte, raw


def _html_attribute(node: "Node", source: bytes, path: str) -> tuple[bytes, bytes]:
    """
    Accept only ordinary ASCII attribute names and take values from original tree ranges.

    Preserving entity and quote boundaries lets scripts strictly verify the actual source spelling.
    """
    line = node.start_point.row + 1
    parts = node.children
    name = parts[0]
    key = source[name.start_byte : name.end_byte].lower()
    if (
        name.type != "attribute_name"
        or not re.fullmatch(rb"[a-z][a-z0-9-]*", key)
        or key.startswith(b"on")
        or key in {b"srcdoc", b"xmlns", b"is", b"style", b"http-equiv"}
    ):
        raise _failure(path, "Unsupported HTML attribute", line)
    if len(parts) == 1:
        return key, b""
    value = parts[-1]
    if len(parts) != 3 or source[name.end_byte : value.start_byte].strip(HTML_WHITESPACE) != b"=":
        raise _failure(path, "Unsupported HTML attribute boundary", line)
    raw = source[value.start_byte : value.end_byte]
    if value.type == "quoted_attribute_value":
        return key, raw[1:-1]
    if value.type != "attribute_value" or not re.fullmatch(rb"[^ \t\r\n\f\"'<>`=]+", raw):
        raise _failure(path, "Unsupported HTML attribute boundary", line)
    return key, raw


def _static_svg_tag(node: "Node", tag: bytes, source: bytes) -> bool:
    """Permit only the static icon subset, without comments or embedded HTML in foreign content."""
    if tag not in {b"svg", b"path", b"g", b"defs", b"lineargradient", b"stop"}:
        return False
    parent = node.parent
    while parent is not None and parent.type == "element":
        start = parent.named_children[0]
        if source[start.start_byte : start.start_byte + 4].lower() == b"<svg":
            body = source[parent.start_byte : parent.end_byte]
            return b"<!" not in body and re.search(
                rb"<(?!/?(?:svg|path|g|defs|lineargradient|stop)(?:[ \t\r\n/>]))", body, re.I
            ) is None
        parent = parent.parent
    return False


def _html_tag(node: "Node", source: bytes, path: str) -> tuple[bytes, dict[bytes, bytes]]:
    """
    Cross-check tag boundaries and attribute gaps from the mature tree to keep loose whitespace from forming tags.

    Allowed void elements and omitted closing forms are preserved.
    """
    line = node.start_point.row + 1
    opening, name, *remaining = node.children
    closing = remaining[-1]
    tag = source[name.start_byte : name.end_byte].lower()
    if name.type != "tag_name" or (tag not in HTML_ELEMENTS and not _static_svg_tag(node, tag, source)):
        raise _failure(path, "Unsupported HTML element", line)
    if opening.end_byte != name.start_byte:
        raise _failure(path, "Unsupported HTML tag boundary", line)
    attributes: dict[bytes, bytes] = {}
    last = name.end_byte
    for attribute in remaining[:-1]:
        gap = source[last : attribute.start_byte]
        if attribute.type != "attribute" or not gap or gap.strip(HTML_WHITESPACE):
            raise _failure(path, "Unsupported HTML tag boundary", line)
        key, value = _html_attribute(attribute, source, path)
        if tag in {b"script", b"iframe"} and key in attributes:
            raise _failure(path, f"Duplicate {tag.decode('ascii')} attribute", line)
        attributes[key] = value
        last = attribute.end_byte
    if source[last : closing.start_byte].strip(HTML_WHITESPACE):
        raise _failure(path, "Unsupported HTML tag boundary", line)
    return tag, attributes


def _check_html_title(start: "Node", path: str) -> None:
    """
    Accept only titles with explicit start and end tags and text or entity children.

    Browsers parse titles in a special character-data state, so these restrictions keep body boundaries consistent.
    """
    parent = start.parent
    children = [child.type for child in parent.named_children] if parent is not None else []
    if (
        start.type != "start_tag"
        or children[-1:] != ["end_tag"]
        or any(kind not in {"text", "entity"} for kind in children[1:-1])
    ):
        raise _failure(path, "Unsupported title RCDATA context", start.start_point.row + 1)


def _check_html_iframe(
    start: "Node", attributes: dict[bytes, bytes], source: bytes, path: str
) -> None:
    """Accept the sandboxed help index frame with an empty body and no source attribute."""
    parent = start.parent
    children = parent.named_children if parent is not None else []
    if (
        [child.type for child in children] != ["start_tag", "end_tag"]
        or source[start.end_byte : children[-1].start_byte].strip(HTML_WHITESPACE)
        or attributes.keys() - {b"id", b"title", b"sandbox", b"hidden"}
        or attributes.get(b"sandbox") != b"allow-scripts"
    ):
        raise _failure(path, "Unsupported HTML element (iframe context)", start.start_point.row + 1)


def _check_html_script(
    start: "Node", attributes: dict[bytes, bytes], source: bytes, path: str
) -> None:
    """
    Accept only external scripts with explicit start and end tags and an empty body.

    Path and type are checked by original spelling, and comment parsing never needs to load or understand script code.
    """
    line = start.start_point.row + 1
    parent = start.parent
    if parent is None or parent.type != "script_element":
        raise _failure(path, "Unsupported script boundary", line)
    children = parent.named_children
    if [child.type for child in children] != ["start_tag", "raw_text", "end_tag"]:
        raise _failure(path, "Unsupported script boundary", line)
    end = children[-1]
    if source[start.end_byte : end.start_byte].strip(HTML_WHITESPACE):
        raise _failure(path, "Unsupported inline script or data body", line)
    if attributes.keys() - HTML_SCRIPT_ATTRIBUTES:
        raise _failure(path, "Unsupported script attribute", line)
    script_src = attributes.get(b"src", b"")
    if not HTML_SCRIPT_SRC.fullmatch(script_src) or {b".", b".."} & set(script_src.split(b"/")[1:]):
        raise _failure(path, "Unsupported external script src spelling", line)
    if attributes.get(b"type", b"") not in HTML_SCRIPT_TYPES:
        raise _failure(path, "Unsupported script type", line)


def _check_html_node(node: "Node", source: bytes, path: str) -> None:
    """
    Restrict trusted syntax nodes and declared elements exactly, so unknown nodes cannot count as empty comments.

    The complete tree supplies document type and script boundaries.
    """
    if node.is_named and node.type not in HTML_NODES:
        raise _failure(path, "Unsupported HTML syntax context", node.start_point.row + 1)
    if node.type == "doctype" and node.is_named:
        raw = source[node.start_byte : node.end_byte]
        if not re.fullmatch(rb"<!doctype[ \t\r\n\f]+html[ \t\r\n\f]*>", raw, re.IGNORECASE):
            raise _failure(path, "Unsupported HTML doctype", node.start_point.row + 1)
    if node.type in HTML_TAG_NODES:
        tag, attributes = _html_tag(node, source, path)
        if node.type == "end_tag":
            return
        if tag == b"title":
            _check_html_title(node, path)
        elif tag == b"iframe":
            _check_html_iframe(node, attributes, source, path)
        elif tag == b"script":
            _check_html_script(node, attributes, source, path)


def _html_ranges(source: bytes, root: "Node", path: str) -> list[CommentRange]:
    """
    Validate the whole syntax tree, then restrict each comment and embedding context before delivery.

    Recognized real ranges reach both consumers only after the entire document passes.
    """
    nodes = tuple(_checked_nodes(root, path))
    spans = [_html_comment_span(node, path) for node in nodes if node.type == "comment"]
    for node in nodes:
        _check_html_node(node, source, path)
    return convert_ranges(source, spans, path)


def _parse_stylesheet(parser: "Parser", source: bytes) -> "Tree":
    """Mask only the ASCII name of a recognized container query before reparsing at the same byte offsets."""
    tree = parser.parse(source)
    if not tree.root_node.has_error:
        return tree
    normalized = bytearray(source)
    pending = [tree.root_node]
    while pending:
        node = pending.pop()
        if node.is_error:
            parent = node.parent
            start, end = node.start_byte, node.end_byte
            if (
                parent is not None
                and parent.type == "at_rule"
                and re.fullmatch(rb"@container[ \t]+", source[parent.start_byte : start])
                and re.fullmatch(rb"[a-zA-Z_][a-zA-Z0-9_-]*", source[start:end])
            ):
                normalized[start:end] = b" " * (end - start)
            continue
        if node.has_error:
            pending.extend(node.children)
    return parser.parse(bytes(normalized))


def comment_ranges(source: bytes, language: str, path: str) -> list[CommentRange]:
    """Validate the entire source before returning ranges, and omit Shell first-line interpreter directives.

    Those directives are not explanatory ranges for the ratio consumer.
    """
    if language in {"sql", "powershell"}:
        scan = mysql_spans if language == "sql" else powershell_spans
        try:
            return convert_ranges(source, scan(source), path)
        except MySQLCommentError as error:
            raise _failure(path, str(error), error.line) from None
        except PowerShellError as error:
            raise _failure(path, str(error)) from None
    return _tree_ranges(source, language, path)


def _tree_ranges(source: bytes, language: str, path: str) -> list[CommentRange]:
    """Parse the requested grammar after validating the raw bytes for that source language."""
    if language not in GRAMMARS:
        raise _failure(path, "Unsupported source language")
    try:
        source.decode("utf-8")
    except UnicodeDecodeError:
        raise _failure(path, "Invalid UTF-8") from None
    if language == "java" and b"\\u" in source:
        raise _failure(path, "Unsupported Java Unicode escape")
    # The fixed Java grammar swallows code after a bare carriage return into the line comment, so reject this raw byte
    # sequence before constructing any parser.
    if language == "java" and re.search(rb"\r(?!\n)", source):
        raise _failure(path, "Unsupported Java bare carriage return")
    if language == "html" and any(marker in source for marker in HTML_TEMPLATE_MARKERS):
        raise _failure(path, "Unsupported HTML template marker")
    parser = _parser(language, path)
    tree = _parse_stylesheet(parser, source) if language == "css" else parser.parse(source)
    if language == "html":
        return _html_ranges(source, tree.root_node, path)
    return convert_ranges(source, _comment_spans(tree.root_node, language, path), path)


def _comment_spans(root: "Node", language: str, path: str) -> list[tuple[int, int, bytes]]:
    """Project trusted non-HTML comment nodes from a fully checked tree."""
    spans: list[tuple[int, int, bytes]] = []
    for node in _checked_nodes(root, path):
        if node.type in COMMENT_KINDS[language]:
            if language == "css":
                _check_css_context(node, path)
            raw = node.text
            if raw is None:
                raise _failure(path, "Invalid comment span")
            if not (language == "shell" and node.start_byte == 0 and raw.startswith(b"#!")):
                spans.append((node.start_byte, node.end_byte, raw))
    return spans
