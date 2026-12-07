"""Verify source lines from XMind archives and the bounds on uploaded content."""

from io import BytesIO
import json
from zipfile import ZIP_DEFLATED, ZipFile

import pytest

from srv.core.problem import Problem
from srv.resources.services.requirements_xmind import extract_xmind


def _archive(*parts: tuple[str, str]) -> bytes:
    buffer = BytesIO()
    with ZipFile(buffer, "w", ZIP_DEFLATED) as archive:
        for name, content in parts:
            archive.writestr(name, content)
    return buffer.getvalue()


def test_modern_xmind_projects_paths_plain_notes_branches_and_local_relationships():
    raw = _archive(
        (
            "content.json",
            json.dumps(
                [
                    {
                        "title": "Checkout",
                        "rootTopic": {
                            "title": "Refunds",
                            "children": {
                                "detached": [{"id": "manual", "title": "Review"}],
                                "attached": [
                                    {
                                        "id": "limit",
                                        "title": "申请上限",
                                        "notes": {
                                            "plain": {"content": "30 days\n\nInclude receipts"},
                                            "html": {"content": "Ignored HTML"},
                                        },
                                        "href": "https://example.invalid/private-file",
                                    },
                                    {
                                        "title": "Exceptions",
                                        "children": {"callout": [{"title": "Ask support"}]},
                                    },
                                ],
                            },
                        },
                        "relationships": [
                            {"end1Id": "limit", "end2Id": "manual", "title": "escalates to"},
                            {"end1Id": "limit", "end2Id": "external", "title": "Missing target"},
                        ],
                    },
                    {"title": "Accounts", "rootTopic": {"title": "Sign in"}},
                ]
            ),
        ),
        ("attachments/unreferenced.txt", "Ignored attachment"),
        ("content.xml", "Old export ignored when modern content is available"),
    )

    assert extract_xmind(raw, 4096) == [
        {"line": 1, "text": "Checkout / Refunds"},
        {"line": 2, "text": "Checkout / Refunds / 申请上限"},
        {"line": 3, "text": "Checkout / Refunds / 申请上限 [note] 30 days"},
        {"line": 4, "text": "Checkout / Refunds / 申请上限 [note] Include receipts"},
        {"line": 5, "text": "Checkout / Refunds / Exceptions"},
        {"line": 6, "text": "Checkout / Refunds / Exceptions / Ask support"},
        {"line": 7, "text": "Checkout / Refunds / Review"},
        {
            "line": 8,
            "text": "Checkout / Refunds / 申请上限 [relationship: escalates to] Checkout / Refunds / Review",
        },
        {"line": 9, "text": "Accounts / Sign in"},
    ]


def test_legacy_xmind_uses_the_same_source_line_shape():
    raw = _archive(
        (
            "content.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0"'
            ' xmlns:xlink="http://www.w3.org/1999/xlink">'
            '<sheet><title>Billing</title><topic id="root"><title>Invoices</title>'
            '<children><topics type="attached"><topic id="child" xlink:href="file:///unused">'
            "<title>Due date</title><notes><plain>Net 30 &amp; local rules</plain>"
            "<html>Ignored HTML</html></notes></topic></topics></children></topic>"
            '<relationships><relationship end1="root" end2="child"/></relationships>'
            "</sheet></xmap-content>",
        ),
    )

    assert extract_xmind(raw, 4096) == [
        {"line": 1, "text": "Billing / Invoices"},
        {"line": 2, "text": "Billing / Invoices / Due date"},
        {"line": 3, "text": "Billing / Invoices / Due date [note] Net 30 & local rules"},
        {"line": 4, "text": "Billing / Invoices [relationship] Billing / Invoices / Due date"},
    ]


@pytest.mark.parametrize(
    "parts",
    [
        (("metadata.json", "{}"),),
        (("content.json", "{}"),),
        (("content.json", '[{"title":"Requirements"}]'),),
        (("content.json", '[{"rootTopic":{"title":"one","title":"two"}}]'),),
        (("content.json", '[{"rootTopic":{"title":"\\ud800"}}]'),),
        (("content.json", '[{"rootTopic":{"children":{"attached":{}}}}]'),),
        (("content.xml", '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">'),),
        (
            (
                "content.xml",
                '<!DOCTYPE xmap-content [<!ENTITY placeholder "Not document text">]>'
                '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0">'
                "<sheet><topic><title>&placeholder;</title></topic></sheet></xmap-content>",
            ),
        ),
    ],
)
def test_invalid_xmind_content_returns_the_public_error(parts):
    with pytest.raises(Problem) as error:
        extract_xmind(_archive(*parts), 4096)

    assert (error.value.status, error.value.code) == (422, "REQUIREMENT_SOURCE_INVALID")


def test_duplicate_archive_members_are_rejected():
    with pytest.warns(UserWarning, match="Duplicate name"):
        raw = _archive(
            ("content.json", '[{"rootTopic":{"title":"First"}}]'),
            ("content.json", '[{"rootTopic":{"title":"Shadowing"}}]'),
        )

    with pytest.raises(Problem) as error:
        extract_xmind(raw, 4096)

    assert (error.value.status, error.value.code) == (422, "REQUIREMENT_SOURCE_INVALID")


def test_oversized_upload_is_rejected_before_zip_parsing():
    raw = b"x" * (10 * 1024 * 1024 + 1)

    with pytest.raises(Problem) as error:
        extract_xmind(raw, 4096)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")


@pytest.mark.parametrize(
    ("part", "content"),
    [
        ("content.json", '[{"rootTopic":{"title":"' + "x" * (2 * 1024 * 1024) + '"}}]'),
        (
            "content.json",
            '[{"rootTopic":' + '{"children":{"attached":[' * 300 + "{}" + "]}}" * 300 + "}]",
        ),
        (
            "content.xml",
            '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0"><sheet>'
            + '<topic><children><topics type="attached">' * 300
            + "</topics></children></topic>" * 300
            + "</sheet></xmap-content>",
        ),
    ],
)
def test_unpacked_content_and_structure_have_independent_limits(part, content):
    with pytest.raises(Problem) as error:
        extract_xmind(_archive((part, content)), 8 * 1024 * 1024)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")


def test_extraction_budget_applies_to_encoded_utf8_source_lines():
    raw = _archive(("content.json", '[{"title":"图","rootTopic":{"title":"审核"}}]'))
    result = [{"line": 1, "text": "图 / 审核"}]
    budget = len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    assert extract_xmind(raw, budget) == result
    with pytest.raises(Problem) as error:
        extract_xmind(raw, budget - 1)

    assert (error.value.status, error.value.code) == (413, "REQUIREMENT_SOURCE_LIMIT")
