"""Compose one test plan from located source paragraphs, table rows and image transcripts."""

from collections import defaultdict
from collections.abc import Iterable, Sequence
from itertools import groupby
import re
from typing import Any

from srv.core.problem import Problem
from srv.resources.services.requirement_parsing_sources import EvidenceFile

_SECTIONS = {
    "scope": (
        "范围与前置条件",
        r"适用|准备|前置|背景|范围|验收起点|scope|prerequisit|precondition",
    ),
    "rules": ("业务规则", r"规则|受理|策略|政策|流程|条件|rule|polic|business"),
    "acceptance": (
        "验收场景与预期结果",
        r"验收|观察|执行|操作|复核|预期|步骤|acceptance|expected|scenario|step",
    ),
    "data": ("测试数据", r"示例|矩阵|用例数据|测试数据|fixture|test data"),
    "edges": (
        "边界与异常",
        r"异常|边界|过期|到期|超时|失败|并发|重放|重复|拒绝|超限|边缘|boundary|exception|retry|failure",
    ),
    "other": ("其他来源内容", r"(?!)"),
}


def _literal(value: str) -> str:
    return re.sub(r"([\\`*_{}\[\]()<>#!|~])", r"\\\1", value)


def _category(label: str, default: str) -> str:
    for key, (_, pattern) in _SECTIONS.items():
        if re.search(pattern, label, flags=re.IGNORECASE):
            return key
    return default


def _is_heading(text: str) -> bool:
    return text.startswith("#") or (
        len(text) <= 32 and not re.search(r"[，。；：、!?/\[\],.:;]", text)
    )


def _paragraphs(doc: EvidenceFile) -> list[tuple[str, str, str]]:
    section = _category(doc.name, "other")
    result = []
    for locator, text in doc.rows:
        if _is_heading(text):
            section = _category(text, section)
        # Mind maps keep a complete topic path per line; classify each branch independently.
        if doc.name.lower().endswith(".xmind"):
            group = _category(text, section)
        else:
            group = section
        result.append((group, locator, text))
    return result


def _column_number(column: str) -> int:
    number = 0
    for char in column:
        number = number * 26 + ord(char) - ord("A") + 1
    return number


def _table(sheet: dict[str, Any]) -> str:
    name = _literal(sheet["sheet"])
    if not sheet["rows"]:
        return ""
    # Physical cell coordinates keep arbitrary and sparse workbooks meaningful, including multiple
    # header rows, and preserve the relationship between each column label and its test values.
    rows = []
    columns = set()
    for raw in sheet["rows"]:
        cells = {}
        for ref, value in raw.items():
            column = ref.rstrip("0123456789")
            row_number = ref[len(column) :]
            cells[(row_number, column)] = _literal(value).replace("\n", " ↵ ")
            columns.add(column)
        for number in dict.fromkeys(number for number, _ in cells):
            rows.append(
                (number, {column: value for (row, column), value in cells.items() if row == number})
            )
    ordered = sorted(columns, key=_column_number)
    # A sparse sheet spanning thousands of columns must stay compact and readable.
    if len(ordered) > 16:
        return "\n".join(
            f"- **{name}!{col}{row}**　{value}"
            for row, items in rows
            for col, value in items.items()
        )
    lines = [
        "| " + " | ".join(["行", *ordered]) + " |",
        "| " + " | ".join(["---"] * (len(ordered) + 1)) + " |",
    ]
    for row, items in rows:
        lines.append("| " + " | ".join([row, *[items.get(col, "") for col in ordered]]) + " |")
    return "\n".join(lines)


def _quote(text: str) -> str:
    return "\n".join("> " + _literal(part) for part in text.splitlines())


def _blocks(rows: Iterable[tuple[str, str, str]], word: bool) -> str:
    paragraphs: list[str] = []
    table_row = re.compile(r"^\[Table (\d+), row (\d+)\] (.*)$", re.DOTALL)
    located = [(loc, text, table_row.match(text) if word else None) for _, loc, text in rows]
    for number, group in groupby(located, key=lambda item: item[2][1] if item[2] else None):
        if number is None:
            paragraphs.extend(f"**{_literal(loc)}**\n{_quote(text)}" for loc, text, _ in group)
            continue
        cells = [
            (
                loc,
                match[2],
                dict(
                    re.findall(r"\[Cell (\d+)\] (.*?)(?= \| \[Cell \d+\] |$)", match[3], re.DOTALL)
                ),
            )
            for loc, _, match in group
            if match
        ]
        columns = sorted({col for _, _, values in cells for col in values}, key=int)
        if len(columns) > 16:
            for loc, row, values in cells:
                paragraphs.extend(
                    f"**{loc} · 表 {number} · {row}/{col}**\n{_quote(value)}"
                    for col, value in values.items()
                )
            continue
        lines = [
            "| " + " | ".join(["来源", f"表 {number} 行", *columns]) + " |",
            "| " + " | ".join(["---"] * (len(columns) + 2)) + " |",
        ]
        for loc, row, values in cells:
            lines.append(
                "| "
                + " | ".join(
                    [
                        loc,
                        row,
                        *[_literal(values.get(col, "")).replace("\n", " ↵ ") for col in columns],
                    ]
                )
                + " |"
            )
        paragraphs.append("\n".join(lines))
    return "\n\n".join(paragraphs)


def _source_sections(doc: EvidenceFile, label: str) -> Iterable[tuple[str, str]]:
    if doc.worksheets:
        for sheet in doc.worksheets:
            table = _table(sheet)
            if table:
                yield "data", f"**{label}　{_literal(sheet['sheet'])}**\n\n{table}"
    else:
        for section, block in groupby(_paragraphs(doc), key=lambda item: item[0]):
            yield (
                section,
                f"**{label}　{_literal(doc.name)}**\n\n"
                + _blocks(block, doc.name.lower().endswith(".docx")),
            )


def merge_markdown(
    title: str, documents: Sequence[EvidenceFile], supplements: dict[int, list[tuple[str, str]]]
) -> str:
    """Group evidence by test purpose without inventing scenarios or detaching source locations."""
    entries: dict[str, list[str]] = defaultdict(list)
    sources = []
    for index, doc in enumerate(documents, 1):
        sources.append(f"{index}. {_literal(doc.name)}")
        label = f"文件 {index}"
        for section, content in _source_sections(doc, label):
            entries[section].append(content)
        if doc.needs_model:
            notes = supplements.get(index)
            if not notes:
                raise Problem(
                    422, "REQUIREMENT_PARSE_INCOMPLETE", "An original requires further review"
                )
            for locator, text in notes:
                section = _category(text, _category(doc.name, "other"))
                entries[section].append(
                    f"**{label}　{_literal(locator)}（模型辅助提取）**\n{_quote(text)}"
                )
    result = [f"# {_literal(title)}", "## 需求来源\n\n" + "\n".join(sources)]
    for section, (heading, _) in _SECTIONS.items():
        if entries[section]:
            result.extend([f"## {heading}", *entries[section]])
    return "\n\n".join(result)
