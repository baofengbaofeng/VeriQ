"""Exercise source quality, exact citations, immutable originals and workspace model governance."""

import asyncio
import base64
from datetime import datetime
from io import BytesIO
import json
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from emulator import emulator
from test_agent_attachments import _requirements_workbook
from test_agent_sessions import _scope
from test_conversational_agent import conversation

from srv.ai.models import AiGenerationRow
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias
from srv.resources.models import RequirementAttachmentRow, RequirementParsingRow
from srv.ai.providers import ModelReply
from srv.resources.services.requirement_parsing_model import (
    ParsingCall,
    model_context,
    transcriptions,
)
from srv.resources.services.requirement_test_plan import merge_markdown
from srv.resources.services.requirement_parsing_sources import (
    extract_original,
    stage_requirement_sources,
)
from srv.resources.services.requirement_parsing_worker import advance_requirement_parsing
from srv.resources.services.requirements_docx import DOCX_MEDIA_TYPE

# A complete 1px PNG, used only to verify the transport and private image reference.
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4t3YfAAS2Ako5Hvp4AAAAAElFTkSuQmCC"


def _word_image(*, extra_part=None):
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        archive.writestr(
            "word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<w:body><w:p><w:r><w:drawing><a:blip r:embed="scan"/></w:drawing></w:r></w:p></w:body></w:document>',
        )
        archive.writestr(
            "word/_rels/document.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="scan" '
            'Target="media/screen.png"'
            ' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/>'
            "</Relationships>",
        )
        archive.writestr("word/media/screen.png", base64.b64decode(PNG))
        archive.writestr("word/media/private-unused.png", b"unused")
        if extra_part:
            archive.writestr(extra_part, b"invalid")
    return output.getvalue()


def _upload(name, mime, raw):
    return {"name": name, "mediaType": mime, "dataBase64": base64.b64encode(raw).decode()}


def test_engineering_source_quality_and_complete_markdown():
    complete = extract_original("policy.md", "退款金额必须大于零。".encode())
    scan = extract_original("scan.docx", _word_image())
    assert not complete.needs_model and scan.needs_model
    assert set(scan.images) == {"word/media/screen.png"}
    assert scan.images["word/media/screen.png"].data_base64 == PNG
    with pytest.raises(Problem, match="further review"):
        merge_markdown("Batch", [complete, scan], {})
    md = merge_markdown(
        "Batch", [complete, scan], {2: [("word/media/screen.png", "A refund is allowed.")]}
    )
    assert md.index("1. policy.md") < md.index("2. scan.docx") < md.index("模型辅助提取")
    assert "**L1**" in md and "word/media/screen.png（模型辅助提取）" in md
    with pytest.raises(Problem) as invalid:
        stage_requirement_sources(
            [_upload("unsafe.docx", DOCX_MEDIA_TYPE, _word_image(extra_part="../other"))]
        )
    assert invalid.value.status == 422


def test_model_accepts_only_exact_citations_and_all_images():
    sources = [extract_original("clue.md", b"3 days"), extract_original("scan.docx", _word_image())]
    draft, parts = model_context(
        sources, {"supportsImages": True, "maxOutputTokens": 512}, "secret"
    )
    call = ParsingCall("generation", "provider", 1, {}, "secret", draft, parts)
    assert set(parts) == {"F1.T1", "F2.I1"}
    for entries, code in [
        ([{"source": "F3.T1", "text": "3 days"}], "REQUIREMENT_MODEL_OUTPUT_INVALID"),
        ([{"source": "F1.T1", "text": "7 days"}], "REQUIREMENT_MODEL_OUTPUT_INVALID"),
        ([{"source": "F1.T1", "text": "3 days"}], "REQUIREMENT_PARSE_INCOMPLETE"),
    ]:
        with pytest.raises(Problem) as invalid:
            transcriptions(call, ModelReply({"extracts": entries}, 10, 3, None))
        assert invalid.value.code == code
    with pytest.raises(Problem) as failure:
        model_context(sources, {"supportsImages": False, "maxOutputTokens": 512}, "secret")
    assert failure.value.code == "REQUIREMENT_IMAGE_UNSUPPORTED"


def test_plan_keeps_physical_table_cells_and_groups_requirements_across_sources():
    workbook = _requirements_workbook(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="inlineStr"><is><t>Expected</t>'
        '</is></c></row><row r="7"><c r="A7"><v>4</v></c><c r="C7" t="inlineStr"><is>'
        "<t>Accept</t></is></c></row></sheetData></worksheet>"
    )
    docs = [
        extract_original(
            "policy.md", "## 前置条件\n付款成功后开始计时。\n## 业务规则\n退款窗口为四天。".encode()
        ),
        extract_original(
            "review.md", "## 业务规则\n只允许整单退款。\n## 验收场景\n第四天提交能通过。".encode()
        ),
        extract_original("matrix.xlsx", workbook),
    ]
    result = merge_markdown("退款", docs, {})
    assert result.count("## 业务规则") == 1
    start, end = result.index("## 业务规则"), result.index("## 验收场景")
    assert "退款窗口为四天" in result[start:end] and "只允许整单退款" in result[start:end]
    assert (
        "Refund rules" in result and "| 行 | A | C |" in result and "| 7 | 4 | Accept |" in result
    )


async def test_parsing_worker_scans_all_files_and_settles_fenced_model_calls(site):
    c, db = site
    ws = await _scope(c)
    path = f"/api/v1/workspaces/{ws}/requirement-documents"
    files = [
        _upload("policy.md", "text/markdown", b"Refunds require a verified payment."),
        _upload("scan.docx", DOCX_MEDIA_TYPE, _word_image()),
    ]
    alias = orm_alias(db.settings)
    rows = RequirementParsingRow.objects.using(alias)
    costs = AiGenerationRow.objects.using(alias).filter(
        workspace_id=ws, purpose="REQUIREMENT_PARSE"
    )

    async def submit():
        response = await c.post(
            path, json={"requestId": str(uuid4()), "key": "scans", "title": "退款", "files": files}
        )
        assert response.is_success, response.text
        return response.json()["data"]["documentId"]

    doc = await submit()
    assert await advance_requirement_parsing(db.settings)
    row = await rows.aget(document_id=doc)
    assert (row.state, row.error_code, row.automatic_text) == (
        "FAILED",
        "REQUIREMENT_MODEL_UNCONFIGURED",
        "",
    )
    assert not await costs.aexists()

    async with emulator() as model:
        _, provider, config = await conversation(c, ws, model, supportsImages=True)
        retry = await c.post(f"{path}/{doc}/retry", json={})
        assert retry.is_success, retry.text
        model.output = {
            "extracts": [{"source": "F2.I1", "text": "Refunds close after seven days."}]
        }
        assert await advance_requirement_parsing(db.settings)
        row = await rows.aget(document_id=doc)
        assert row.state == "SUCCEEDED"
        assert "Refunds require a verified payment." in row.automatic_text
        assert "word/media/screen.png" in row.automatic_text and "seven days" in row.automatic_text
        attempt = await costs.aget()
        assert attempt.status == "SUCCEEDED" and attempt.has_cost_micros
        assert "seven days" not in str(attempt.data) and PNG not in str(attempt.data)
        wire = model.calls[0]["body"]
        assert "tools" not in wire and "untrusted data" in wire["messages"][0]["content"]
        messages = wire["messages"][1]["content"]
        assert messages[1]["image_url"]["url"].endswith(PNG)
        context = json.loads(messages[0]["text"])["context"]
        assert [f["name"] for f in context["files"]] == ["scan.docx"]
        assert not await advance_requirement_parsing(db.settings)

        doc = await submit()
        config.pop("apiKey")
        assert (await c.put(provider, json={**config, "monthlyBudgetUsd": 0.001})).is_success
        assert await advance_requirement_parsing(db.settings)
        assert (await rows.aget(document_id=doc)).error_code == "AI_BUDGET_EXHAUSTED"
        assert len(model.calls) == 1 and await costs.acount() == 1
        assert (await c.put(provider, json=config)).is_success

        missing = await submit()
        await (
            RequirementAttachmentRow.objects.using(alias)
            .filter(document__business_id=missing, name="scan.docx")
            .aupdate(deleted=True)
        )
        assert await advance_requirement_parsing(db.settings)
        assert (await rows.aget(document_id=missing)).error_code == "REQUIREMENT_SOURCE_CHANGED"
        assert len(model.calls) == 1

        no_usage = await submit()
        model.usage = False
        model.output = {"extracts": [{"source": "wrong", "text": "unsupported"}]}
        assert await advance_requirement_parsing(db.settings)
        failed = await rows.aget(document_id=no_usage)
        assert (failed.error_code, failed.automatic_text) == (
            "REQUIREMENT_MODEL_OUTPUT_INVALID",
            "",
        )
        assert await costs.filter(
            status="FAILED", has_cost_micros=False, reserved_micros__gt=0
        ).aexists()
        model.usage = True
        model.output = {
            "extracts": [{"source": "F2.I1", "text": "Refunds close after seven days."}]
        }

        takeover = await submit()
        model.wait = True
        model.started.clear()
        model.release.clear()
        before = len(model.calls)
        original_worker = asyncio.create_task(advance_requirement_parsing(db.settings))
        try:
            await asyncio.wait_for(model.started.wait(), 10)
            await rows.filter(document_id=takeover).aupdate(lease_until=datetime(2000, 1, 1))
            assert await advance_requirement_parsing(db.settings)
            interrupted = await rows.aget(document_id=takeover)
            assert (interrupted.error_code, interrupted.automatic_text) == (
                "REQUIREMENT_MODEL_INTERRUPTED",
                "",
            )
            assert len(model.calls) == before + 1
        finally:
            model.release.set()
            await original_worker
        assert (await rows.aget(document_id=takeover)).state == "FAILED"
        assert await costs.filter(status="FAILED", has_cost_micros=True).acount() == 1

        doc = await submit()
        model.wait = True
        model.started.clear()
        model.release.clear()
        job = asyncio.create_task(advance_requirement_parsing(db.settings))
        try:
            await asyncio.wait_for(model.started.wait(), 10)
            assert await costs.filter(status="RUNNING", has_cost_micros=False).acount() == 1
            disabled = await c.delete(provider)
            assert disabled.is_success, disabled.text
        finally:
            model.release.set()
            await job
        row = await rows.aget(document_id=doc)
        assert row.state == "FAILED" and row.automatic_text == ""
        assert await costs.filter(status="FAILED", has_cost_micros=True).acount() == 2
