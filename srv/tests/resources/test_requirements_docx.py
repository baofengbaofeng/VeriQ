"""Word requirement extraction preserves stable citations and bounds untrusted input."""

from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

import pytest

from srv.core.problem import Problem
from srv.resources.services.requirements_docx import extract_docx


_DOCUMENT = "word/document.xml"
_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_STRICT_NS = "http://purl.oclc.org/ooxml/wordprocessingml/main"


def _package(*parts: tuple[str, str | bytes]) -> bytes:
    buffer = BytesIO()
    with ZipFile(buffer, "w", compression=ZIP_DEFLATED) as archive:
        for name, content in parts:
            archive.writestr(name, content)
    return buffer.getvalue()


def _document(body: str, namespace: str = _NS) -> str:
    return f'<w:document xmlns:w="{namespace}"><w:body>{body}</w:body></w:document>'


def _paragraph(text: str) -> str:
    return f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"


def test_docx_keeps_stable_order_and_grid_labels_for_table_rows():
    body = (
        f"{_paragraph('Overview')}<w:p/><w:tbl>"
        f'<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>{_paragraph("Rule")}</w:tc>'
        f"<w:tc>{_paragraph('Expected result')}</w:tc></w:tr>"
        f'<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:p/></w:tc>'
        f"<w:tc>{_paragraph('Both conditions apply')}{_paragraph('Check both outcomes')}</w:tc></w:tr>"
        f"</w:tbl>{_paragraph('After the table')}"
    )

    assert extract_docx(_package((_DOCUMENT, _document(body))), 1024) == [
        {"line": 1, "text": "Overview"},
        {"line": 3, "text": "[Table 1, row 1] [Cell 1] Rule | [Cell 3] Expected result"},
        {
            "line": 4,
            "text": "[Table 1, row 2] [Cell 3] Both conditions apply\nCheck both outcomes",
        },
        {"line": 5, "text": "After the table"},
    ]


def test_docx_preserves_nested_tables_and_content_controls():
    body = (
        "<w:sdt><w:sdtContent><w:tbl><w:tr><w:tc>"
        f"{_paragraph('Parent')}<w:tbl><w:tr><w:tc>{_paragraph('Child')}</w:tc></w:tr></w:tbl>"
        "</w:tc></w:tr></w:tbl></w:sdtContent></w:sdt>"
        f"<w:tbl><w:tr><w:tc>{_paragraph('Next table')}</w:tc></w:tr></w:tbl>"
    )

    assert extract_docx(_package((_DOCUMENT, _document(body))), 1024) == [
        {"line": 1, "text": "[Table 1, row 1] [Cell 1] Parent\n[Table 2, row 1] [Cell 1] Child"},
        {"line": 2, "text": "[Table 3, row 1] [Cell 1] Next table"},
    ]


def test_docx_marks_embedded_content_and_uses_visible_hyperlink_text():
    body = (
        '<w:p><w:r><w:t xml:space="preserve">Follow </w:t></w:r>'
        '<w:hyperlink xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'r:id="ref"><w:r><w:t>the rule</w:t></w:r></w:hyperlink>'
        "<w:del><w:r><w:delText>Deleted text</w:delText></w:r></w:del>"
        "<w:r><w:tab/><w:drawing/><w:br/><w:t>Then retry</w:t></w:r></w:p>"
        '<w:altChunk xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        'r:id="ref"/>'
    )
    relationships = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="ref" TargetMode="External" Target="https://example.test/unread" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"/>'
        "</Relationships>"
    )

    assert extract_docx(
        _package((_DOCUMENT, _document(body)), ("word/_rels/document.xml.rels", relationships)),
        1024,
    ) == [
        {
            "line": 1,
            "text": "Follow the rule\t[Embedded Word content requires review]\nThen retry",
        },
        {"line": 2, "text": "[Embedded Word content requires review]"},
    ]


def test_docx_accepts_utf16_and_strict_wordprocessingml():
    source = _document(_paragraph("需求"), _STRICT_NS).encode("utf-16")

    assert extract_docx(_package((_DOCUMENT, source)), 6) == [{"line": 1, "text": "需求"}]


@pytest.mark.parametrize(
    "source",
    [
        b"not a Word archive",
        _package(("word/other.xml", _document(_paragraph("Rule")))),
        _package((_DOCUMENT, "<document>")),
        _package((_DOCUMENT, _document(_paragraph("Rule"), "urn:fake-word"))),
        _package((_DOCUMENT, _document("<w:p/>"))),
        _package((_DOCUMENT, _document("<p><t>Unqualified text</t></p>"))),
        _package(
            (
                _DOCUMENT,
                '<?xml version="1.0" encoding="unrecognized"?>' + _document(_paragraph("Rule")),
            )
        ),
        _package((_DOCUMENT, _document(_paragraph("Rule"))), ("../other.xml", "ignored")),
        _package(
            (_DOCUMENT, ("<!DOCTYPE w:document>" + _document(_paragraph("Rule"))).encode("utf-16"))
        ),
    ],
)
def test_docx_rejects_invalid_structure(source):
    with pytest.raises(Problem) as error:
        extract_docx(source, 1024)

    assert (error.value.status, error.value.code) == (422, "REQUIREMENT_SOURCE_INVALID")


def test_docx_rejects_ambiguous_archive_entries():
    with pytest.warns(UserWarning, match="Duplicate name"):
        source = _package(
            (_DOCUMENT, _document(_paragraph("First body"))),
            (_DOCUMENT, _document(_paragraph("Second body"))),
        )

    with pytest.raises(Problem) as error:
        extract_docx(source, 1024)

    assert (error.value.status, error.value.code) == (422, "REQUIREMENT_SOURCE_INVALID")


def test_docx_enforces_the_utf8_text_limit():
    source = _package((_DOCUMENT, _document(_paragraph("需求"))))

    with pytest.raises(Problem) as error:
        extract_docx(source, 5)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")


def test_docx_enforces_the_upload_limit():
    with pytest.raises(Problem) as error:
        extract_docx(b"x" * (2 * 1024 * 1024 + 1), 1024)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")


@pytest.mark.parametrize(
    "parts",
    [
        (("word/media/large.bin", b"x" * (2 * 1024 * 1024 + 1)),),
        tuple((f"word/media/document-{index}.bin", b"") for index in range(256)),
        tuple((f"word/media/document-{index}.bin", b"x" * 1024 * 1024) for index in range(9)),
    ],
)
def test_docx_bounds_unused_archive_parts(parts):
    source = _package((_DOCUMENT, _document(_paragraph("Rule"))), *parts)

    with pytest.raises(Problem) as error:
        extract_docx(source, 1024)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")


@pytest.mark.parametrize("extra", ["<w:sdt>" * 100 + "</w:sdt>" * 100, "<w:p/>" * 100_000])
def test_docx_bounds_xml_before_extracting_text(extra):
    source = _package((_DOCUMENT, _document(_paragraph("Rule") + extra)))

    with pytest.raises(Problem) as error:
        extract_docx(source, 1024)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")
