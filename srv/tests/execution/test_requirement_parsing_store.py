"""Exercise parsing leases, manual edits and legacy compatibility against MySQL."""

import asyncio
from datetime import timedelta
from uuid import uuid4

from django.db import connections, IntegrityError, transaction
import pytest

from srv.core.problem import Problem
from srv.persistence.django_orm import database_utc, orm_alias, run_orm_connection
from srv.resources.models import RequirementDocumentRow, RequirementParsingRow
from srv.resources.services import requirement_parsing_store as store


async def test_expired_claims_manual_edits_and_workspace_scope(migrated_settings):
    alias = orm_alias(migrated_settings)
    workspace, other, employee, doc, legacy = (str(uuid4()) for _ in range(5))
    actor = f"USER:{employee}"

    def prepare():
        with transaction.atomic(using=alias), connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_users (business_id,email) VALUES (%s,'parser@example.test')",
                [employee],
            )
            cursor.executemany(
                "INSERT INTO veriq_workspaces (business_id,`key`) VALUES (%s,%s)",
                [(workspace, "own"), (other, "other")],
            )
            cursor.execute(
                "INSERT INTO veriq_workspace_members (workspace_id,"
                "user_id,role,status) VALUES (%s,%s,'OWNER','ACTIVE')",
                [workspace, employee],
            )
            for identifier in (doc, legacy):
                record = RequirementDocumentRow.objects.using(alias).create(
                    business_id=identifier,
                    workspace_id=workspace,
                    key=identifier,
                    source_name="a.md",
                    source_format="MARKDOWN",
                    revision=1,
                    content_hash="a" * 64,
                    source_fragments=[],
                    created_by=actor,
                    updated_by=actor,
                    created_at=database_utc(alias),
                )
                if identifier == doc:
                    store.create_pending(alias, record, actor)
        with pytest.raises(IntegrityError), transaction.atomic(using=alias):
            RequirementParsingRow.objects.using(alias).create(
                document_id=doc,
                workspace_id=other,
                state="PENDING",
                created_by=actor,
                updated_by=actor,
            )

    await run_orm_connection(alias, prepare)
    claims = await asyncio.gather(
        *(run_orm_connection(alias, lambda: store.claim_next(alias)) for _ in range(2))
    )
    assert sum(claim is not None for claim in claims) == 1
    first = next(claim for claim in claims if claim is not None)

    def exercise():
        def expire():
            RequirementParsingRow.objects.using(alias).filter(document_id=doc).update(
                lease_until=database_utc(alias) - timedelta(seconds=1),
            )

        assert store.claim_current(alias, first)
        expire()
        assert not store.claim_current(alias, first)
        second = store.claim_next(alias)
        assert (
            second and second.token != first.token and second.parse_cycle == first.parse_cycle == 1
        )
        assert not store.finish_claim(alias, first, text="late")
        expire()
        third = store.claim_next(alias)
        assert third and third.token != second.token
        expire()
        assert store.claim_next(alias) is None
        assert store.get_parsing(alias, workspace, doc).state == "FAILED"
        assert store.retry_parsing(alias, workspace, doc, employee).parse_cycle == 2
        final = store.claim_next(alias)
        assert final and final.parse_cycle == 2
        with pytest.raises(Problem, match="Parsing must finish"):
            store.save_manual(alias, workspace, doc, employee, store.MarkdownEdit(0, "premature"))
        assert store.finish_claim(alias, final, text="Automatic")
        assert not store.finish_claim(alias, final, error_code="STALE")
        assert store.get_parsing(alias, other, doc) is None
        with pytest.raises(Problem, match="Workspace permission"):
            store.save_manual(alias, other, doc, employee, store.MarkdownEdit(0, "forbidden"))
        with pytest.raises(Problem, match="blank"):
            store.save_manual(alias, workspace, doc, employee, store.MarkdownEdit(0, " "))
        stored = store.save_manual(alias, workspace, doc, employee, store.MarkdownEdit(0, "Edited"))
        assert (stored.automatic_text, stored.manual_text, stored.edit_revision) == (
            "Automatic",
            "Edited",
            1,
        )
        with pytest.raises(Problem, match="changed"):
            store.save_manual(alias, workspace, doc, employee, store.MarkdownEdit(0, "stale edit"))
        assert store.get_parsing(alias, workspace, doc).manual_text == "Edited"
        assert store.get_parsing(alias, workspace, legacy) is None
        historical = store.save_manual(
            alias,
            workspace,
            legacy,
            employee,
            store.MarkdownEdit(0, "Edited legacy", legacy_text="Historical"),
        )
        assert (historical.automatic_text, historical.edit_revision) == ("Historical", 1)

    await run_orm_connection(alias, exercise)
