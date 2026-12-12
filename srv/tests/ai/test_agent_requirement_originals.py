"""Send exact revision originals, editable Markdown and private history over real Agent endpoints."""

import base64
from io import BytesIO
import json
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

from emulator import emulator
from employee_fixture import workspace
from test_agent_attachments import _file, _requirements_workbook, _stream_events
from test_agent_sessions import _scope
from test_conversational_agent import conversation

from srv.agent.services import agent_requirement_attachments as selected
from srv.agent.models import AgentAttachmentRow, AgentHistoryTurnRow
from srv.ai.models import AiGenerationRow
from srv.persistence.django_orm import orm_alias
from srv.resources.services.requirement_parsing_worker import advance_requirement_parsing
from srv.resources.services.requirements_docx import DOCX_MEDIA_TYPE
from srv.resources.services.requirements_spreadsheet import EXCEL_MEDIA_TYPE


def _archive(part, content):
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        archive.writestr(part, content)
    return output.getvalue()


def _uploads():
    return [
        _file("terms.md", "text/markdown", b"Refunds require a paid order."),
        _file(
            "values.xlsx",
            EXCEL_MEDIA_TYPE,
            _requirements_workbook(
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                '<row r="3"><c r="A3" t="s"><v>0</v></c></row></sheetData></worksheet>'
            ),
        ),
        _file(
            "policy.docx",
            DOCX_MEDIA_TYPE,
            _archive(
                "word/document.xml",
                '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                "<w:p><w:r><w:t>Refund from verified account</w:t></w:r></w:p></w:body></w:document>",
            ),
        ),
        _file(
            "cases.xmind",
            "application/x-xmind",
            _archive(
                "content.json",
                '[{"title":"Orders","rootTopic":{"id":"refund","title":"Refund acceptance boundary"}}]',
            ),
        ),
    ]


async def test_exact_originals_wait_for_send_and_bind_history_and_replay(site, monkeypatch):
    c, db = site
    ws = await _scope(c)
    path = f"/api/v1/workspaces/{ws}/requirement-documents"
    source = _uploads()

    async def imported(path, files):
        response = await c.post(
            path, json={"requestId": str(uuid4()), "key": "refund", "files": files}
        )
        assert response.is_success, response.text
        document_id = response.json()["data"]["documentId"]
        assert await advance_requirement_parsing(db.settings)
        return document_id, (await c.get(f"{path}/{document_id}")).json()["data"]["originals"]

    doc, sources = await imported(path, source)
    foreign_doc, foreign = await imported(path, [source[0]])
    other_ws = await workspace(c, "other")
    other_doc, other = await imported(
        f"/api/v1/workspaces/{other_ws}/requirement-documents", [source[0]]
    )
    edit = {"expectedRevision": 0, "markdown": "Approve refunds only after manual review."}
    assert (await c.patch(f"{path}/{doc}", json=edit)).is_success
    ids = [item["attachmentId"] for item in sources]
    reads = []
    actual_read = selected.read_original

    def counted(settings, row):
        reads.append(row.business_id)
        return actual_read(settings, row)

    monkeypatch.setattr(selected, "read_original", counted)
    alias = orm_alias(db.settings)

    async def counts():
        return (
            await AgentHistoryTurnRow.objects.using(alias).acount(),
            await AgentAttachmentRow.objects.using(alias).acount(),
            await AiGenerationRow.objects.using(alias).acount(),
        )

    async with emulator() as model:
        turns, _, _ = await conversation(c, ws, model)
        model.output = {"reply": "Review completed."}
        assert (await c.get(turns)).is_success
        before = await counts()
        request = {
            "requestId": str(uuid4()),
            "text": "Design tests",
            "requirementDocumentId": doc,
            "requirementAttachmentIds": ids,
        }
        bad_requests = [
            ({key: value for key, value in request.items() if key != "requirementDocumentId"}, 400),
            ({**request, "requirementAttachmentIds": [ids[0], ids[0]]}, 400),
            ({**request, "requirementAttachmentIds": [ids[0], ids[0].upper()]}, 422),
            ({**request, "requirementDocumentId": foreign_doc}, 404),
            ({**request, "requirementAttachmentIds": [foreign[0]["attachmentId"]]}, 404),
            (
                {
                    **request,
                    "requirementDocumentId": other_doc,
                    "requirementAttachmentIds": [other[0]["attachmentId"]],
                },
                404,
            ),
            ({**request, "attachments": [_file("a.md", "text/markdown", b"x")] * 7}, 422),
            ({**request, "text": "confirm action"}, 422),
        ]
        for invalid, status in bad_requests:
            denied = await c.post(turns, json=invalid)
            assert denied.status_code == status, denied.text
        assert await counts() == before and reads == [] and not model.calls
        response = await c.post(turns, json=request)
        assert response.is_success, response.text
        receipt = response.json()["data"]
        assert receipt["status"] == "COMPLETED" and reads == ids

        def context():
            content = model.calls[-1]["body"]["messages"][-1]["content"]
            return json.loads(content if isinstance(content, str) else content[0]["text"])[
                "context"
            ]

        ctx = context()
        assert ctx["requirementDocument"]["markdown"] == edit["markdown"]
        assert [item["requirementAttachmentId"] for item in ctx["attachments"]] == ids
        for expected, item in zip(
            (
                "Refunds require",
                "Refund rules!A3",
                "verified account",
                "Refund acceptance boundary",
            ),
            ctx["attachments"],
            strict=True,
        ):
            assert expected in item["content"]
        assert [item["name"] for item in receipt["attachments"]] == ["terms.md"]
        for actual, expected in zip(receipt["attachmentDetails"], source, strict=True):
            assert actual["mediaType"] == expected["mediaType"]
            response = await c.get(f"{turns}/{receipt['id']}/attachments/{actual['attachmentId']}")
            assert response.content == base64.b64decode(expected["dataBase64"])
        assert (await c.post(turns, json=request)).json()["data"] == receipt
        assert (
            await c.post(turns, json={**request, "requirementAttachmentIds": ids[::-1]})
        ).status_code == 409
        assert reads == ids and len(model.calls) == 1
        model.stream_responses.append(_stream_events("OPENAI_COMPATIBLE"))
        streamed = await c.post(
            turns + "/stream",
            json={**request, "requestId": str(uuid4()), "requirementAttachmentIds": [ids[-1]]},
        )
        assert (
            streamed.is_success
            and "Review completed" not in streamed.text
            and "Diagram received" in streamed.text
        )
        ctx = context()
        assert [item["name"] for item in ctx["attachments"]] == ["cases.xmind"] and ctx[
            "requirementDocument"
        ]["markdown"] == edit["markdown"]
        assert reads == [*ids, ids[-1]]
        no_files = {**request, "requestId": str(uuid4()), "requirementAttachmentIds": []}
        assert (await c.post(turns, json={**no_files, "text": ""})).status_code == 400
        assert (await c.post(turns, json=no_files)).is_success
        ctx = context()
        assert ctx["requirementDocument"]["markdown"] == edit["markdown"]
        assert "source" not in ctx["requirementDocument"] and "attachments" not in ctx
        assert reads == [*ids, ids[-1]]
