"""Check attachment admission, provider message mapping, and history content isolation.

Use the public contract, real employee sessions, and the local model protocol.
"""

import base64
from io import BytesIO
import json
import struct
from uuid import uuid4
import zlib
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from emulator import emulator
from jsonschema import ValidationError
from test_agent_sessions import _scope
from test_conversational_agent import conversation
from test_publish import published
from employee_fixture import client, new_member

from srv.ai.providers import DraftContext, ProviderGateway
from srv.core.problem import Problem
from srv.agent.services.agent_attachments import TEXT_ATTACHMENT_LIMIT, read_attachments
from srv.core.validation import validate_api
from srv.resources.services.requirement_parsing_worker import advance_requirement_parsing
from srv.resources.services.requirements_spreadsheet import extract_spreadsheet

PNG_DATA = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4t3YfAAS2Ako5Hvp4AAAAAElFTkSuQmCC"
)


def _file(name, media_type, data):
    """Construct a standard Base64 request from raw bytes.

    Avoid dependence on browser MIME inference and verify outbound files byte for byte.
    """
    return {"name": name, "mediaType": media_type, "dataBase64": base64.b64encode(data).decode()}


def _decode_upload(call, adapter):
    """Verify the image's real bytes in the protocol request.

    Return the context carried by an independent text block so callers check attachment content rather than
    file names.
    """
    parts = call["body"]["messages"][-1]["content"]
    if adapter == "ANTHROPIC":
        assert parts[1]["source"] == {"type": "base64", "media_type": "image/png", "data": PNG_DATA}
    else:
        assert parts[1]["image_url"]["url"] == f"data:image/png;base64,{PNG_DATA}"
    return json.loads(parts[0]["text"])["context"]


def test_attachment_only_turn_requires_a_nonempty_file_list():
    """A file-only turn is still valid conversation input.

    An empty body combined with an empty file list cannot create any paid model request.
    """
    request = {"requestId": str(uuid4()), "text": ""}
    valid_file = _file("plan.md", "text/markdown", b"Plan")
    validate_api("AgentTurnSubmit", {**request, "attachments": [valid_file]})
    svg = _file("x.svg", "image/svg+xml", b"<svg/>")
    for extra in ({}, {"attachments": []}, {"attachments": [svg]}):
        with pytest.raises(ValidationError):
            validate_api("AgentTurnSubmit", {**request, **extra})
    with pytest.raises(ValidationError):
        validate_api("AgentTurnSubmit", {**request, "text": "\n", "attachments": [valid_file]})


def test_text_excerpt_and_image_integrity_are_checked():
    """Limit text sent to the model and keep the original attachment metadata.

    Reject binaries disguised as text, corrupt pixel containers, and submissions trying to turn file names
    into directory addresses.
    """
    large = b"X" * TEXT_ATTACHMENT_LIMIT
    files = [_file("full.txt", "text/plain", large), _file("extra.csv", "text/csv", b"Id")]
    attachments = read_attachments(files)
    assert attachments.metadata[0]["sizeBytes"] == len(large)
    assert attachments.materials[0]["contentTruncated"] == "true"
    assert attachments.materials[1]["content"] == "Id"
    assert (
        sum(len(entry["content"].encode()) for entry in attachments.materials)
        <= TEXT_ATTACHMENT_LIMIT
    )
    png = bytearray(base64.b64decode(PNG_DATA))
    png[29] ^= 1
    for invalid in (
        _file("broken.png", "image/png", bytes(png)),
        _file("binary.txt", "text/plain", b"\x00text"),
        _file("../plan.txt", "text/plain", b"Invalid name"),
        _file("broken.jpg", "image/jpeg", b"\xff\xd8\xff\xd9"),
        {
            "name": "plan.txt",
            "mediaType": "text/plain",
            "dataBase64": "data:text/plain;base64,AAAA",
        },
    ):
        with pytest.raises(Problem) as error:
            read_attachments([invalid])
        assert error.value.code == "AGENT_ATTACHMENT_INVALID"


def test_attachment_limit_is_ten_mib_per_file_and_ten_files():
    """Accept the file size boundary independently of the aggregate and enforce the batch limit."""
    source = base64.b64decode(PNG_DATA)
    size = 10 * 1024 * 1024
    part = b"tEXt" + b"X" * (size - len(source) - 12)
    png = (
        source[:-12]
        + struct.pack(">I", len(part) - 4)
        + part
        + struct.pack(">I", zlib.crc32(part))
        + source[-12:]
    )
    image = _file("large.png", "image/png", png)
    text = _file("note.txt", "text/plain", b"Note")
    files = [image, *[text] * 9]
    validate_api("AgentTurnSubmit", {"requestId": str(uuid4()), "text": "", "attachments": files})
    assert [row["sizeBytes"] for row in read_attachments(files).metadata] == [size, *[4] * 9]
    for invalid in ([*files, text], [_file("large.png", "image/png", png + b"x")]):
        with pytest.raises(Problem) as result:
            read_attachments(invalid)
        assert result.value.code == "AGENT_ATTACHMENT_LIMIT"


_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _requirements_workbook(worksheet: str, *, sheet_target="worksheets/sheet1.xml") -> bytes:
    """Build a small workbook with named sheets and relationship-based part resolution."""
    output = BytesIO()
    sheet_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel_ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    with ZipFile(output, "w", ZIP_DEFLATED) as workbook:
        workbook.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{sheet_ns}" xmlns:r="{rel_ns}">'
            '<sheets><sheet name="Refund rules" sheetId="1" r:id="rId1"/></sheets></workbook>',
        )
        workbook.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<Relationships xmlns="{package_ns}">'
            f'<Relationship Id="rId1" Type="{rel_ns}/worksheet" Target="{sheet_target}"/>'
            f'<Relationship Id="rId2" Type="{rel_ns}/sharedStrings" Target="sharedStrings.xml"/>'
            "</Relationships>",
        )
        workbook.writestr(
            "xl/sharedStrings.xml",
            f'<sst xmlns="{sheet_ns}"><si><r><t>Refund </t></r><r><t>days</t></r></si></sst>',
        )
        workbook.writestr("xl/worksheets/sheet1.xml", worksheet)
    return output.getvalue()


def test_excel_requirements_preserve_sources_without_evaluating_formulas():
    """Spreadsheet cells carry their locations and use only the cached values of formulas."""
    sheet_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    workbook = _requirements_workbook(
        f'<worksheet xmlns="{sheet_ns}"><sheetData>'
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr">'
        "<is><t>Inclusive boundary</t></is></c></row>"
        '<row r="4"><c r="A4"><f>SUM(A2:A3)</f><v>7</v></c>'
        '<c r="C4"><f>SUM(A5:A6)</f></c></row></sheetData></worksheet>',
    )
    upload = _file("requirements.xlsx", _XLSX, workbook)
    validate_api(
        "RequirementDocumentImport", {"requestId": str(uuid4()), "key": "refund", "file": upload}
    )
    assert json.loads(extract_spreadsheet(workbook, TEXT_ATTACHMENT_LIMIT)) == [
        {
            "sheet": "Refund rules",
            "rows": [
                {"A1": "Refund days", "C1": "Inclusive boundary"},
                {"A4": "7", "C4": "[Formula result unavailable]"},
            ],
        },
    ]


@pytest.mark.parametrize("target", ["https://example.test/remote.xml", "../outside.xml"])
def test_excel_requirements_reject_external_and_traversal_parts(target):
    """Workbook relationships are confined to the uploaded package and never initiate network reads."""
    workbook = _requirements_workbook("<unused/>", sheet_target=target)
    with pytest.raises(Problem) as raised:
        extract_spreadsheet(workbook, TEXT_ATTACHMENT_LIMIT)
    assert raised.value.code == "REQUIREMENT_SOURCE_INVALID"


async def test_excel_requirements_send_located_values_from_the_selected_revision(site):
    """Import a workbook and ground a model call in its immutable workspace revision."""
    c, db = site
    workspace = await _scope(c)
    workbook = _requirements_workbook(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheetData><row r="8"><c r="B8" t="inlineStr"><is><t>requirement-at-b8</t></is></c>'
        "</row></sheetData></worksheet>",
    )
    upload = _file("requirements.xlsx", _XLSX, workbook)
    revision = await c.post(
        f"/api/v1/workspaces/{workspace}/requirement-documents",
        json={
            "requestId": str(uuid4()),
            "key": "refund",
            "file": upload,
        },
    )
    assert revision.is_success, revision.text
    document_id = revision.json()["data"]["documentId"]
    assert await advance_requirement_parsing(db.settings)
    async with emulator() as model:
        path, _, _ = await conversation(c, workspace, model)
        model.output = {"reply": "What is the cutoff for refund eligibility?"}
        request = {
            "requestId": str(uuid4()),
            "text": "Design refund cases",
            "requirementDocumentId": document_id,
        }
        response = await c.post(path, json=request)
        assert response.is_success, response.text
        parts = model.calls[-1]["body"]["messages"][-1]["content"]
        context = json.loads(parts if isinstance(parts, str) else parts[0]["text"])["context"]
        assert context["requirementDocument"]["source"]["worksheets"] == [
            {"sheet": "Refund rules", "rows": [{"B8": "requirement-at-b8"}]},
        ]
        assert (await c.post(path, json=request)).json()["data"] == response.json()["data"]
        assert len(model.calls) == 1
        history = await c.get(path)
        assert "requirement-at-b8" not in history.text and upload["dataBase64"] not in history.text


async def test_requirement_revisions_are_paged_and_can_ground_a_conversation(site):
    """Verify import replay, isolation, exact source anchors, and binding to Agent intent through Web HTTP."""
    c, db = site
    workspace = await _scope(c)
    other_response = await c.post(
        "/api/v1/workspaces", json={"key": "other-space", "name": "Other space"}
    )
    assert other_response.is_success, other_response.text
    other = other_response.json()["data"]["id"]
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    data = {
        "requestId": str(uuid4()),
        "key": "refund",
        "file": _file("policy.md", "text/markdown", b"# Refund conditions\n\nWithin seven days."),
    }
    created = await c.post(path, json=data)
    assert created.is_success, created.text
    revision = created.json()["data"]
    assert revision["revision"] == 1
    assert "source" not in revision
    document_id = revision["documentId"]
    assert revision["parseStatus"] == "PENDING"
    dashboard_path = f"/api/v1/workspaces/{workspace}/quality/dashboard"
    assert (await c.get(dashboard_path)).json()["data"]["requirements"] == {"total": 1, "linked": 0}
    pending = (await c.get(f"{path}/{document_id}")).json()["data"]
    assert "markdown" not in pending and "source" not in pending
    assert (await c.get(path, params={"parsedOnly": "true"})).json()["data"]["total"] == 0
    assert (await c.post(f"{path}/{document_id}/retry", json={})).status_code == 409
    assert (
        await c.patch(
            f"{path}/{document_id}", json={"expectedRevision": 0, "markdown": "premature"}
        )
    ).status_code == 409
    assert (
        await c.post(
            f"{path}/{document_id}/case-links",
            json={"caseVersionId": str(uuid4()), "location": {"line": 1}},
        )
    ).status_code == 409
    assignment_body = {
        "requestId": str(uuid4()),
        "title": "Premature use",
        "documentId": document_id,
        "steps": [{"instruction": "Check eligibility", "expected": "A decision"}],
    }
    assert (
        await c.post(f"/api/v1/workspaces/{workspace}/manual-tests", json=assignment_body)
    ).status_code == 404
    assert (await c.get(f"/api/v1/workspaces/{workspace}/manual-tests")).json()["data"][
        "total"
    ] == 0
    assert await advance_requirement_parsing(db.settings)
    response = await c.get(f"{path}/{document_id}")
    assert response.json()["data"]["originalAvailable"] is True
    original = await c.get(f"{path}/{document_id}/original")
    assert original.content == base64.b64decode(data["file"]["dataBase64"])
    assert original.headers["cache-control"] == "private, no-store"
    assert response.json()["data"]["source"] == {
        "lines": [
            {"line": 1, "text": "# Refund conditions"},
            {"line": 3, "text": "Within seven days."},
        ]
    }
    catalog_id = await published(
        c,
        db,
        workspace,
        "refund_elements",
        "ELEMENT_CATALOG",
        {
            "schemaVersion": "1.0",
            "elements": [{"key": "refund", "locator": {"by": "veriqId", "value": "refund"}}],
        },
    )
    case_id = await published(
        c,
        db,
        workspace,
        "refund_test",
        "CASE",
        {
            "schemaVersion": "1.0",
            "caseKey": "refund_test",
            "title": "Refund boundary",
            "kind": "READ",
            "roleKey": "reader",
            "catalogVersionId": catalog_id,
            "steps": [{"id": "open", "action": "goto", "path": "/"}],
        },
    )
    link_path = f"{path}/{document_id}/case-links"
    link_data = {"caseVersionId": case_id, "location": {"line": 3}}
    linked = await c.post(link_path, json=link_data)
    assert linked.is_success, linked.text
    entry = linked.json()["data"]
    assert entry["caseVersionId"] == case_id and entry["status"] == "LINKED"
    assert (await c.post(link_path, json=link_data)).json()["data"]["id"] == entry["id"]
    manual = f"/api/v1/workspaces/{workspace}/manual-tests"
    assignment = await c.post(
        manual,
        json={
            "requestId": str(uuid4()),
            "title": "Check refund limit",
            "caseVersionId": case_id,
            "documentId": document_id,
            "steps": [
                {"instruction": "Check refunds on day six", "expected": "Refund is available"}
            ],
        },
    )
    assert assignment.is_success, assignment.text
    manual_id = assignment.json()["data"]["id"]
    step = await c.put(
        f"{manual}/{manual_id}/steps/1",
        json={"revision": 1, "outcome": "PASSED", "observation": ""},
    )
    assert step.is_success, step.text
    completed = await c.post(
        f"{manual}/{manual_id}/complete", json={"revision": step.json()["data"]["revision"]}
    )
    assert completed.is_success, completed.text
    linked_evidence = (await c.get(link_path)).json()["data"]["items"][0]
    assert linked_evidence["manualEvidence"] == {"id": manual_id, "outcome": "PASSED"}
    covered = await c.get(dashboard_path)
    assert covered.is_success, covered.text
    assert covered.json()["data"]["requirements"] == {"total": 1, "linked": 1}
    changed = {
        **data,
        "file": _file("policy.md", "text/markdown", b"# Refund conditions\nWithin five days."),
    }
    assert (await c.post(path, json=changed)).status_code == 409
    updated = (await c.post(path, json={**changed, "requestId": str(uuid4())})).json()["data"]
    assert updated["revision"] == 2
    assert (await c.get(f"{path}/{updated['documentId']}/original")).content == base64.b64decode(
        changed["file"]["dataBase64"]
    )
    assert (await c.get(f"{path}/{document_id}/original")).content == original.content
    assert (
        await c.get(f"/api/v1/workspaces/{other}/requirement-documents/{document_id}/original")
    ).status_code == 404
    assert (await c.get(dashboard_path)).json()["data"]["requirements"] == {"total": 1, "linked": 0}
    assert await advance_requirement_parsing(db.settings)
    current_coverage = (await c.get(dashboard_path)).json()["data"]["requirements"]
    assert current_coverage == {"total": 1, "linked": 0}
    impact = await c.get(
        f"{path}/{updated['documentId']}/case-links", params={"size": 1, "q": "Refund"}
    )
    assert impact.is_success, impact.text
    assert impact.json()["data"]["items"] == [{**entry, "status": "RETEST"}]
    assert (await c.post(path, json=data)).json()["data"] == revision
    result = (await c.get(path, params={"page": 2, "size": 1, "q": "refund"})).json()["data"]
    importer = (await c.get("/api/v1/auth/session")).json()["data"]["user"]
    assert result["total"] == 2 and result["items"] == [
        {
            **revision,
            "parseStatus": "PARSED",
            "importedBy": {"id": importer["id"], "displayName": importer["displayName"]},
            "attachmentCount": 1,
            "linkedCaseCount": 1,
        }
    ]
    newest = (await c.get(path, params={"size": 1, "q": "refund"})).json()["data"]["items"][0]
    assert newest["documentId"] == updated["documentId"] and newest["linkedCaseCount"] == 1
    additional_location = await c.post(
        f"{path}/{updated['documentId']}/case-links", json={**link_data, "location": {"line": 1}}
    )
    assert additional_location.is_success, additional_location.text
    assert all(item["linkedCaseCount"] == 1 for item in (await c.get(path)).json()["data"]["items"])
    assert (
        await c.get(f"/api/v1/workspaces/{other}/requirement-documents/{document_id}")
    ).status_code == 404

    automatic = (await c.get(f"{path}/{document_id}")).json()["data"]["automaticMarkdown"]
    edit = {
        "expectedRevision": 0,
        "markdown": "# Accepted design\n\nRefund after manager approval.",
    }
    for invalid in [
        {**edit, "markdown": " "},
        {**edit, "expectedRevision": -1},
        {**edit, "extra": True},
    ]:
        assert (await c.patch(f"{path}/{document_id}", json=invalid)).status_code == 400
    assert (
        await c.patch(f"/api/v1/workspaces/{other}/requirement-documents/{document_id}", json=edit)
    ).status_code == 404
    edited = await c.patch(f"{path}/{document_id}", json=edit)
    assert edited.is_success, edited.text
    snapshot = edited.json()["data"]
    assert snapshot["automaticMarkdown"] == automatic
    assert snapshot["markdown"] == snapshot["editedMarkdown"] == edit["markdown"]
    assert snapshot["editRevision"] == 1
    assert (
        await c.patch(f"{path}/{document_id}", json={**edit, "markdown": "stale"})
    ).status_code == 409
    assert (await c.get(f"{path}/{document_id}")).json()["data"]["markdown"] == edit["markdown"]
    async with emulator() as model:
        session, _, _ = await conversation(c, workspace, model)
        model.output = {"reply": "Which calendar applies to the cutoff?"}
        turn = {
            "requestId": str(uuid4()),
            "text": "Design tests",
            "requirementDocumentId": document_id,
        }
        submitted = await c.post(session, json=turn)
        assert submitted.is_success, submitted.text
        parts = model.calls[-1]["body"]["messages"][-1]["content"]
        context = json.loads(parts if isinstance(parts, str) else parts[0]["text"])["context"]
        assert context["requirementDocument"]["documentId"] == document_id
        assert context["requirementDocument"]["markdown"] == edit["markdown"]
        assert "source" not in context["requirementDocument"]
        assert (
            await c.post(session, json={**turn, "requirementDocumentId": updated["documentId"]})
        ).status_code == 409
        assert len(model.calls) == 1


async def test_word_and_xmind_requirements_reuse_the_document_revision_entrypoint(site):
    """Import both Phase 2 source formats through the authenticated Web control operation."""
    c, db = site
    workspace = await _scope(c)
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    fixtures = (
        (
            "policy.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            "<w:body><w:p><w:r><w:t>Word refund rule</w:t></w:r></w:p></w:body></w:document>",
            "DOCX",
            "Word refund rule",
        ),
        (
            "design.xmind",
            "application/x-xmind",
            "content.json",
            '[{"title":"Orders","rootTopic":{"id":"refund","title":"XMind refund rule"}}]',
            "XMIND",
            "XMind refund rule",
        ),
    )
    for name, mime, part, source, expected_format, expected_text in fixtures:
        output = BytesIO()
        with ZipFile(output, "w", ZIP_DEFLATED) as archive:
            archive.writestr(part, source)
        body = {
            "requestId": str(uuid4()),
            "key": expected_format.lower(),
            "file": _file(name, mime, output.getvalue()),
        }
        response = await c.post(path, json=body)
        assert response.is_success, response.text
        receipt = response.json()["data"]
        assert receipt["sourceFormat"] == expected_format
        assert await advance_requirement_parsing(db.settings)
        detail = await c.get(path + "/" + receipt["documentId"])
        assert detail.is_success, detail.text
        assert expected_text in detail.json()["data"]["source"]["lines"][0]["text"]


def _stream_events(adapter):
    """Provide a terminating passage of text for both official streaming protocols.

    Use the real SDK to consume events and check the complete message sequence.
    """
    if adapter == "OPENAI_COMPATIBLE":
        return [
            {
                "id": "chatcmpl_fixture",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "fixture",
                "choices": [
                    {"index": 0, "delta": {"content": "Diagram received"}, "finish_reason": "stop"}
                ],
            }
        ]
    return [
        {
            "type": "message_start",
            "message": {
                "id": "msg_fixture",
                "type": "message",
                "role": "assistant",
                "model": "fixture",
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 80, "output_tokens": 0},
            },
        },
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "Diagram received"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": 40},
        },
        {"type": "message_stop"},
    ]


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
@pytest.mark.parametrize("streamed", [False, True])
async def test_gateway_encodes_images_for_native_sdk(adapter, streamed):
    """Send the same in-memory image and text description to the local protocol service through the real SDK.

    Image usage is counted separately in the input upper bound before the call.
    """
    files = read_attachments([_file("diagram.png", "image/png", base64.b64decode(PNG_DATA))])
    text_context = DraftContext({"attachments": files.materials}, {"type": "object"}, 64)
    image_context = DraftContext(text_context.context, text_context.schema, 64, images=files.images)
    assert image_context.input_bound() > text_context.input_bound()
    async with emulator(port=0) as endpoint:
        endpoint.output = {"reply": "Diagram received"}
        gateway = ProviderGateway(
            {"adapter": adapter, "model": "fixture", "baseURL": endpoint.base_url}, "synthetic-key"
        )
        if streamed:
            endpoint.stream_responses.append(_stream_events(adapter))
            received = []

            async def capture(text):
                """Collect text deltas from the real SDK callback.

                Verify that a model request with an image still advances the current turn interface as soon as
                results arrive.
                """
                received.append(text)

            async def reject_tool(name, arguments):
                """The fixture sends only text replies, so any tool call counts as a protocol regression.

                Report the unexpected tool name and argument names.
                """
                pytest.fail(f"Unexpected tool call {name}: {list(arguments)}")

            result = await gateway.generate_agent_stream(
                image_context, [], capture, None, reject_tool
            )
            assert result.output == "Diagram received" and received == [result.output]
        else:
            result = await gateway.generate(image_context)
            assert result.output == endpoint.output
        assert result.error_code is None
        assert _decode_upload(endpoint.calls[0], adapter) == text_context.context


@pytest.mark.parametrize("adapter", ["OPENAI_COMPATIBLE", "ANTHROPIC"])
async def test_attachment_text_and_image_reach_provider_and_replay_is_content_bound(site, adapter):
    """Send this turn's files as text context or native image blocks.

    History returns only name, type, and size, and reusing a call identifier after modifying a file is blocked.
    """
    c, _ = site
    workspace = await _scope(c)
    async with emulator() as model:
        path, _, _ = await conversation(c, workspace, model, adapter=adapter, supportsImages=True)
        model.output = {"reply": "Prepared requirements"}
        text = b"Plan evidence: attachment-only-unique-value"
        files = [
            _file("plan.md", "text/markdown", text),
            _file("diagram.png", "image/png", base64.b64decode(PNG_DATA)),
        ]
        request = {"requestId": str(uuid4()), "text": "", "attachments": files}
        response = await c.post(path, json=request)
        assert response.is_success, response.text
        turn = response.json()["data"]
        assert turn["status"] == "COMPLETED"
        assert turn["attachments"] == [
            {"name": "plan.md", "mediaType": "text/markdown", "sizeBytes": len(text)},
            {
                "name": "diagram.png",
                "mediaType": "image/png",
                "sizeBytes": len(base64.b64decode(PNG_DATA)),
            },
        ]
        assert (
            _decode_upload(model.calls[-1], adapter)["attachments"][0]["content"] == text.decode()
        )

        for item, upload in zip(turn["attachmentDetails"], files, strict=True):
            download = await c.get(f"{path}/{turn['id']}/attachments/{item['attachmentId']}")
            assert download.is_success, download.text
            assert download.content == base64.b64decode(upload["dataBase64"])
            assert download.headers["cache-control"] == "private, no-store"
        identifier = turn["attachmentDetails"][0]["attachmentId"]
        assert (await c.get(f"{path}/{uuid4()}/attachments/{identifier}")).status_code == 404
        member_id = await new_member(c, workspace, role="EDITOR")
        members = (await c.get(f"/api/v1/workspaces/{workspace}/members")).json()["data"]["items"]
        member = next(row for row in members if row["userId"] == member_id)
        async with client(c, member["email"]) as another:
            assert (
                await another.get(f"{path}/{turn['id']}/attachments/{identifier}")
            ).status_code == 404

        history = await c.get(path)
        assert history.json()["data"]["items"] == [turn]
        assert "attachment-only-unique-value" not in history.text and PNG_DATA not in history.text
        assert (await c.post(path, json=request)).json()["data"] == turn
        mismatch = await c.post(
            path,
            json={
                **request,
                "attachments": [_file("plan.md", "text/markdown", b"Other"), files[1]],
            },
        )
        assert (mismatch.status_code, mismatch.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
        assert len(model.calls) == 1

        followup = await c.post(path, json={"requestId": str(uuid4()), "text": "Continue"})
        assert followup.is_success, followup.text
        new_context = json.dumps(model.calls[-1]["body"])
        assert "attachment-only-unique-value" not in new_context and PNG_DATA not in new_context


async def test_attachment_upload_rejects_wrong_session_and_unsupported_vision(site):
    """Reject sending when image capability is unavailable.

    Another editor in the same workspace cannot use the attachment entry point to reach the owner's private
    session.
    """
    c, _ = site
    workspace = await _scope(c)
    member_id = await new_member(c, workspace, role="EDITOR")
    members = (await c.get(f"/api/v1/workspaces/{workspace}/members")).json()["data"]["items"]
    member = next(row for row in members if row["userId"] == member_id)
    async with emulator() as model:
        path, _, _ = await conversation(c, workspace, model)
        image = _file("diagram.png", "image/png", base64.b64decode(PNG_DATA))
        request = {"requestId": str(uuid4()), "text": "Read the screenshot", "attachments": [image]}
        response = await c.post(path, json=request)
        assert (response.status_code, response.json()["code"]) == (422, "AGENT_IMAGE_UNSUPPORTED")
        bogus = _file("diagram.png", "image/png", b"arbitrary payload")
        rejected = await c.post(path, json={**request, "attachments": [bogus]})
        assert (rejected.status_code, rejected.json()["code"]) == (422, "AGENT_ATTACHMENT_INVALID")
        async with client(c, member["email"]) as another:
            unauthorized = await another.post(path, json=request)
        assert (unauthorized.status_code, unauthorized.json()["code"]) == (
            404,
            "AGENT_SESSION_NOT_FOUND",
        )
        assert not model.calls


async def test_invalid_attachment_batches_leave_history_and_receipts_unchanged(site):
    """Check the count and decoded file limit through the native conversation entry point."""
    c, _ = site
    workspace = await _scope(c)
    async with emulator() as model:
        path, _, _ = await conversation(c, workspace, model)
        generations = f"/api/v1/workspaces/{workspace}/ai/generations"
        baseline = (await c.get(generations)).json()["data"]
        request_id = str(uuid4())
        extra_files = [_file("note.txt", "text/plain", b"note")] * 11
        oversize = [_file("note.txt", "text/plain", b"X" * (10 * 1024 * 1024 + 1))]
        for files, status, code in (
            (extra_files, 400, "INVALID_REQUEST"),
            (oversize, 413, "AGENT_ATTACHMENT_LIMIT"),
        ):
            rejected = await c.post(
                path,
                json={"requestId": request_id, "text": "Read the material", "attachments": files},
            )
            assert (rejected.status_code, rejected.json()["code"]) == (status, code)
        assert (await c.get(path)).json()["data"]["items"] == []
        assert (await c.get(generations)).json()["data"] == baseline
        assert not model.calls

        source = b"X" * (10 * 1024 * 1024)
        accepted = await c.post(
            path,
            json={
                "requestId": request_id,
                "text": "",
                "attachments": [_file("note.txt", "text/plain", source)],
            },
        )
        assert accepted.is_success, accepted.text
        turn = accepted.json()["data"]
        assert "attachments" not in turn
        assert turn["attachmentOnly"] is True
        assert turn["text"] == "Sent attachments"
        assert turn["attachmentDetails"][0]["sizeBytes"] == len(source)
        assert (await c.get(path)).json()["data"]["items"] == [turn]
        assert len(model.calls) == 1
        model_parts = model.calls[0]["body"]["messages"][-1]["content"]
        assert len(json.dumps(model_parts)) < 65536


async def test_requirement_upload_checks_decoded_size_before_saving(site):
    """Reject a file one byte over the limit even when its Base64 length fits the schema."""
    c, _ = site
    workspace = await _scope(c)
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    before = (await c.get(path)).json()["data"]
    request_id = str(uuid4())
    request = {"requestId": request_id, "key": "oversize"}
    rejected = await c.post(
        path,
        json={
            **request,
            "file": _file("source.md", "text/markdown", b"X" * (10 * 1024 * 1024 + 1)),
        },
    )
    assert (rejected.status_code, rejected.json()["code"]) == (413, "REQUIREMENT_SOURCE_LIMIT")
    assert (await c.get(path)).json()["data"] == before
    accepted = await c.post(
        path, json={**request, "file": _file("source.md", "text/markdown", b"# Source")}
    )
    assert accepted.is_success
    assert accepted.json()["data"]["revision"] == 1


async def _import_counts(db, workspace):
    from srv.operations.models import AuditRow
    from srv.persistence.django_orm import orm_alias
    from srv.resources.models import RequirementAttachmentRow, RequirementDocumentRow

    alias = orm_alias(db.settings)
    documents = RequirementDocumentRow.objects.using(alias).filter(workspace_id=workspace)
    attachments = RequirementAttachmentRow.objects.using(alias).filter(document__in=documents)
    audits = AuditRow.objects.using(alias).filter(
        workspace_id=workspace, action="requirement.imported"
    )
    return await documents.acount(), await attachments.acount(), await audits.acount()


async def test_requirement_batch_rejection_and_ten_file_boundary(site):
    """Rejected imports leave the revision, originals and import audit untouched."""
    c, db = site
    workspace = await _scope(c)
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    request = {"requestId": str(uuid4()), "key": "batch"}
    file = _file("policy.md", "text/markdown", b"Rule")
    for invalid, status in (
        ({}, 400),
        ({"title": "   ", "file": file}, 400),
        ({"title": "T" * 201, "file": file}, 400),
        ({"title": 7, "file": file}, 400),
        ({"file": file, "files": [file]}, 400),
        ({"files": []}, 400),
        ({"files": [file] * 11}, 400),
        ({"files": file}, 400),
        ({"files": [file, {"name": "empty.md"}]}, 400),
        ({"files": [file, {**file, "extra": True}]}, 400),
        ({"files": [file, {**file, "dataBase64": "??!!"}]}, 422),
        ({"files": [file, {**file, "name": "bad.xlsx"}]}, 422),
        ({"files": [file, _file("extra.md", "text/markdown", b"X" * (24 * 1024))]}, 413),
    ):
        rejected = await c.post(path, json={**request, **invalid})
        assert rejected.status_code == status, rejected.text
        assert await _import_counts(db, workspace) == (0, 0, 0)

    await new_member(c, workspace)
    async with client(c, "member@example.com") as viewer:
        assert (await viewer.post(path, json={**request, "files": [file]})).status_code == 403
    assert await _import_counts(db, workspace) == (0, 0, 0)

    accepted = await c.post(path, json={**request, "files": [file] * 10})
    assert accepted.is_success, accepted.text
    assert accepted.json()["data"]["revision"] == 1
    assert await _import_counts(db, workspace) == (1, 10, 1)
    (item,) = (await c.get(path)).json()["data"]["items"]
    assert (item["attachmentCount"], item["linkedCaseCount"]) == (10, 0)


async def test_requirement_batch_downloads_replay_and_source_locations(site):
    """A mixed batch has one revision with ordered source anchors and independent immutable downloads."""
    c, db = site
    workspace = await _scope(c)
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    policy = _file("policy.md", "text/markdown", b"\nRefund term")
    workbook = _requirements_workbook(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheetData><row r="8"><c r="B8" t="inlineStr"><is><t>Maximum refund</t></is></c></row></sheetData></worksheet>'
    )
    sheet = _file("values.xlsx", _XLSX, workbook)
    request = {
        "requestId": str(uuid4()),
        "key": "refund",
        "title": "退款验收条件",
        "files": [policy, sheet],
    }
    created = await c.post(path, json=request)
    assert created.is_success, created.text
    revision = created.json()["data"]
    detail_path = f"{path}/{revision['documentId']}"
    assert await advance_requirement_parsing(db.settings)
    detail = (await c.get(detail_path)).json()["data"]
    assert detail["title"] == revision["title"] == "退款验收条件"
    by_title = (await c.get(path, params={"q": "验收条件"})).json()["data"]
    assert by_title["total"] == 1 and by_title["items"][0]["documentId"] == revision["documentId"]
    assert (await c.post(path, json={**request, "title": "另一条需求"})).status_code == 409
    assert detail["source"]["lines"] == [
        {"line": 1, "text": "[1. policy.md] L2 Refund term"},
        {"line": 2, "text": "[2. values.xlsx] Refund rules!B8 Maximum refund"},
    ]
    assert detail["originalAvailable"]
    assert [item["name"] for item in detail["originals"]] == [policy["name"], sheet["name"]]
    for item, upload in zip(detail["originals"], request["files"], strict=True):
        assert set(item) == {"attachmentId", "name"}
        response = await c.get(
            detail_path + "/original", params={"attachmentId": item["attachmentId"]}
        )
        assert response.is_success, response.text
        assert response.content == base64.b64decode(upload["dataBase64"])
        assert response.headers["cache-control"] == "private, no-store"
    assert (await c.get(detail_path + "/original")).status_code == 422
    assert (
        await c.get(detail_path + "/original", params={"attachmentId": "invalid"})
    ).status_code == 400

    for changed in ([sheet, policy], [policy, {**sheet, "name": "renamed.xlsx"}], [policy]):
        assert (await c.post(path, json={**request, "files": changed})).status_code == 409
    assert await _import_counts(db, workspace) == (1, 2, 1)
    single_request = {"requestId": str(uuid4()), "key": request["key"], "file": policy}
    newer = (await c.post(path, json=single_request)).json()["data"]
    assert newer["revision"] == 2
    assert newer["title"] == policy["name"]
    replay_as_list = {key: value for key, value in single_request.items() if key != "file"}
    assert (await c.post(path, json={**replay_as_list, "files": [policy]})).json()["data"] == newer
    assert (await c.post(path, json=request)).json()["data"] == revision
    assert await _import_counts(db, workspace) == (2, 3, 2)
    query = {"attachmentId": detail["originals"][1]["attachmentId"]}
    assert (await c.get(f"{path}/{newer['documentId']}/original", params=query)).status_code == 404
    assert (await c.get(detail_path + "/original", params=query)).content == workbook


async def test_requirement_filters_before_paging(site):
    """Intersect revision submitters and public parsing states with search and parsed-only selection."""
    from datetime import timedelta
    from django.utils.timezone import now
    from srv.persistence.django_orm import orm_alias
    from srv.resources.models import RequirementParsingRow

    c, db = site
    workspace = await _scope(c)
    path = f"/api/v1/workspaces/{workspace}/requirement-documents"
    owner = (await c.get("/api/v1/auth/session")).json()["data"]["user"]["id"]
    editor = await new_member(c, workspace, role="EDITOR")

    async def submit(session, key):
        response = await session.post(
            path,
            json={
                "requestId": str(uuid4()),
                "key": key,
                "file": _file("policy.md", "text/markdown", b"# Refund conditions"),
            },
        )
        assert response.is_success, response.text
        return response.json()["data"]["documentId"]

    legacy = await submit(c, "refund-old")
    pending = await submit(c, "refund-open")
    async with client(c, "member@example.com") as other:
        failed = await submit(other, "refund-error")
        running = await submit(other, "refund-running")
        await submit(other, "shipping")
    states = RequirementParsingRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=workspace
    )
    await states.filter(document_id=legacy).aupdate(deleted=True)
    await states.filter(document_id=failed).aupdate(state="FAILED", error_code="INVALID_SOURCE")
    await states.filter(document_id=running).aupdate(
        state="RUNNING", lease_token=str(uuid4()), lease_until=now() + timedelta(minutes=1)
    )

    async def read(**params):
        response = await c.get(path, params=params)
        assert response.is_success, response.text
        return response.json()["data"]

    options = {
        "q": "refund",
        "parseStatuses": "PENDING,FAILED",
        "submitterIds": f"{owner},{editor}",
    }
    rows = await read(**options, size=1, page=2)
    assert rows["total"] == 3 and rows["items"][0]["documentId"] == failed
    rows = await read(**{**options, "submitterIds": editor})
    assert [item["documentId"] for item in rows["items"]] == [running, failed]
    rows = await read(submitterIds=owner, parseStatuses="PENDING")
    assert [item["documentId"] for item in rows["items"]] == [pending]
    assert (await read(**options, parsedOnly="true"))["total"] == 0
    rows = await read(parseStatuses="PARSED")
    assert [item["documentId"] for item in rows["items"]] == [legacy]
    assert (await read(parseStatuses="PARSED,FAILED"))["total"] == 2
    assert (await read(submitterIds=str(uuid4())))["total"] == 0
    before = await _import_counts(db, workspace)
    for invalid in [
        {"submitterIds": "bad"},
        {"submitterIds": ",".join([owner] * 101)},
        {"parseStatuses": "PENDING,RUNNING"},
        {"parseStatuses": ""},
        {"parseStatuses": ["PENDING", "FAILED"]},
    ]:
        assert (await c.get(path, params=invalid)).status_code == 400
    assert await _import_counts(db, workspace) == before
