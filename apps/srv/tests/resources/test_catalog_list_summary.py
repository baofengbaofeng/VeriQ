"""在迁移后的独立 MySQL 上验证元素目录聚合与生产 HTTP 请求。"""

from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from veriq_server.auth.authorization import WorkspaceScope
from veriq_server.db import (
    User,
    Workspace,
    WorkspaceMember,
    Resource,
    ResourceDraft,
    ResourceVersion,
    ResourceDependency,
)
from veriq_server.pagination import Page
from veriq_server.repositories.resource import ResourceRepository
from veriq_server.service import stamp
from veriq_server.services.resource_queries import ResourceFilters, list_resources
from veriq_server.validation import validate_api
from test_auth import login, setup


async def _seed_catalog_versions(session):
    owner, editor, workspace, outside = [str(uuid4()) for _ in range(4)]
    catalog, empty, foreign_catalog, first, second, foreign_case = [str(uuid4()) for _ in range(6)]
    saved_at = datetime(2026, 12, 1, 2, 30)
    session.add_all(
        [
            User(
                id=identifier,
                email=f"{identifier}@example.test",
                display_name=name,
                password_hash="fixture-only",
                created_at=saved_at,
            )
            for identifier, name in ((owner, "Owner"), (editor, "Editor"))
        ]
    )
    session.add_all(
        [
            Workspace(id=identifier, key=identifier, name="Fixture workspace", created_at=saved_at)
            for identifier in (workspace, outside)
        ]
    )
    await session.flush()
    session.add_all(
        [
            Resource(id=identifier, workspace_id=scope, kind=kind, key=key, name=key, status=status)
            for identifier, scope, kind, key, status in (
                (catalog, workspace, "ELEMENT_CATALOG", "alpha", "PUBLISHED"),
                (empty, workspace, "ELEMENT_CATALOG", "beta", "DRAFT"),
                (foreign_catalog, outside, "ELEMENT_CATALOG", "foreign", "PUBLISHED"),
                (first, workspace, "CASE", "case-one", "PUBLISHED"),
                (second, workspace, "CASE", "case-two", "ARCHIVED"),
                (foreign_case, outside, "CASE", "foreign-case", "PUBLISHED"),
            )
        ]
    )
    await session.flush()
    document = {
        "kind": "ELEMENT_CATALOG",
        "document": {"schemaVersion": "1.0", "elements": [{"key": "save"}, {"key": "cancel"}]},
    }
    session.add_all(
        [
            ResourceDraft(
                resource_id=identifier,
                workspace_id=scope,
                revision=2,
                document_json=content,
                updated_by=editor,
                updated_at=saved_at,
            )
            for identifier, scope, content in (
                (catalog, workspace, document),
                (
                    empty,
                    workspace,
                    {
                        "kind": "ELEMENT_CATALOG",
                        "document": {"schemaVersion": "1.0", "elements": []},
                    },
                ),
                (foreign_catalog, outside, document),
            )
        ]
    )
    versions = {}
    for resource_id, scope, kind, numbers in (
        (catalog, workspace, "ELEMENT_CATALOG", (1, 2)),
        (foreign_catalog, outside, "ELEMENT_CATALOG", (1,)),
        (first, workspace, "CASE", (1, 2)),
        (second, workspace, "CASE", (1,)),
        (foreign_case, outside, "CASE", (1,)),
    ):
        for number in numbers:
            identifier = str(uuid4())
            versions[resource_id, number] = identifier
            session.add(
                ResourceVersion(
                    id=identifier,
                    resource_id=resource_id,
                    workspace_id=scope,
                    kind=kind,
                    version_no=number,
                    draft_revision=number,
                    document_json=document,
                    sha256="a" * 64,
                    source_hash="b" * 64,
                    engine_version="fixture",
                    receipt_id=str(uuid4()),
                    published_by=owner,
                    published_at=saved_at,
                )
            )
    await session.flush()
    for scope, source, source_number, target, target_number in (
        (workspace, first, 1, catalog, 1),
        (workspace, first, 2, catalog, 1),
        (workspace, first, 2, catalog, 2),
        (workspace, second, 1, catalog, 2),
        (outside, foreign_case, 1, foreign_catalog, 1),
    ):
        session.add(
            ResourceDependency(
                workspace_id=scope,
                version_id=versions[source, source_number],
                dependency_version_id=versions[target, target_number],
            )
        )
    await session.commit()
    return (
        owner,
        editor,
        workspace,
        outside,
        catalog,
        empty,
        foreign_catalog,
        first,
        document,
        saved_at,
    )


async def test_catalog_summaries_are_saved_scoped_distinct_and_paginated(site):
    _, db = site
    async with db.sessions() as session:
        owner, editor, workspace, _, catalog, empty, foreign_catalog, first, document, saved_at = (
            await _seed_catalog_versions(session)
        )
        repo = ResourceRepository(session, WorkspaceScope(workspace))
        summaries = await repo.catalog_summaries([catalog, empty, foreign_catalog, first])
        assert set(summaries) == {catalog, empty}
        assert summaries[catalog] == {
            "elementCount": 2,
            "referenceCount": 2,
            "lastSavedAt": stamp(saved_at),
            "lastModifiedBy": {"id": editor, "displayName": "Editor"},
        }
        assert summaries[empty]["elementCount"] == summaries[empty]["referenceCount"] == 0
        filters = ResourceFilters(kinds=("ELEMENT_CATALOG",))
        page = await list_resources(
            session, repo, workspace, Page(page=2, size=1), filters, catalog_summary=True
        )
        assert (page["total"], page["totalPages"], len(page["items"])) == (2, 2, 1)
        assert (
            page["items"][0]["id"] == empty
            and page["items"][0]["catalogSummary"]["elementCount"] == 0
        )
        assert not validate_api("ResourceDTO", page["items"][0])
        filtered = await list_resources(
            session, repo, workspace, Page(q="alpha"), filters, catalog_summary=True
        )
        assert filtered["total"] == 1 and filtered["items"][0]["id"] == catalog
        beyond = await list_resources(
            session, repo, workspace, Page(page=9, size=1), filters, catalog_summary=True
        )
        assert beyond["items"] == [] and beyond["total"] == 2
        document["document"]["elements"].append({"key": "extra"})
        await session.execute(
            update(ResourceDraft)
            .where(ResourceDraft.resource_id == catalog)
            .values(
                document_json=document, updated_by=owner, updated_at=saved_at + timedelta(minutes=1)
            )
        )
        await session.commit()
        changed = (await repo.catalog_summaries([catalog]))[catalog]
        assert changed["elementCount"] == 3 and changed["referenceCount"] == 2
        assert changed["lastModifiedBy"] == {"id": owner, "displayName": "Owner"}
        assert changed["lastSavedAt"] == stamp(saved_at + timedelta(minutes=1))


async def test_native_catalog_page_keeps_legacy_scoped_counts_and_never_reads_a_draft(
    site, monkeypatch
):
    pytest.importorskip("MySQLdb")
    from veriq_server.control_orm import ResourceDraftRow

    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    async with db.sessions() as session:
        actor_id = await session.scalar(select(User.id))
        _, editor, workspace, outside, catalog, empty, _, _, _, saved_at = (
            await _seed_catalog_versions(session)
        )
        session.add(
            WorkspaceMember(workspace_id=workspace, user_id=actor_id, role="OWNER", status="ACTIVE")
        )
        await session.commit()

    def reject_materialized_draft(*_args, **_kwargs):
        raise AssertionError("Catalog page materialized a document")

    monkeypatch.setattr(ResourceDraftRow, "from_db", classmethod(reject_materialized_draft))
    endpoint = f"/api/v1/workspaces/{workspace}/resources"
    catalog_filter = {"kind": "ELEMENT_CATALOG", "size": 1}
    first = await browser.get(endpoint, params={**catalog_filter, "q": "aLpHa"})
    assert first.status_code == 200, first.text
    data = first.json()["data"]
    assert (data["total"], data["items"][0]["id"]) == (1, catalog)
    assert data["items"][0]["catalogSummary"] == {
        "elementCount": 2,
        "referenceCount": 2,
        "lastSavedAt": stamp(saved_at),
        "lastModifiedBy": {"id": editor, "displayName": "Editor"},
    }
    second = (await browser.get(endpoint, params={**catalog_filter, "page": 2})).json()["data"]
    assert (second["total"], second["items"][0]["id"]) == (2, empty)
    assert second["items"][0]["catalogSummary"]["referenceCount"] == 0
    for term in ("_", "%", "/"):
        page = (await browser.get(endpoint, params={**catalog_filter, "q": term})).json()["data"]
        assert page["total"] == 0
    filters = {"status": "ARCHIVED", "excludeKind": "DATASET,ELEMENT_CATALOG"}
    archived = (await browser.get(endpoint, params=filters)).json()["data"]
    assert [item["key"] for item in archived["items"]] == ["case-two"]
    exact = (
        await browser.get(
            endpoint, params={**catalog_filter, "key": "beta", "excludeStatus": "PUBLISHED"}
        )
    ).json()["data"]
    assert (exact["total"], exact["items"][0]["id"]) == (1, empty)
    assert (
        await browser.get(endpoint.replace(workspace, outside), params=catalog_filter)
    ).status_code == 403
