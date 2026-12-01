"""在显式指定的临时 MySQL 库验证元素目录聚合；不使用会重置开发库的 site 夹具。"""

import os
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from veriq_server.auth.authorization import WorkspaceScope
from veriq_server.db import (
    Base,
    User,
    Workspace,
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


@pytest.fixture
async def catalog_session():
    url = os.environ.get("VERIQ_CATALOG_SUMMARY_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Explicit disposable catalog-summary database required")
    engine = create_async_engine(url, hide_parameters=True, connect_args={"charset": "utf8mb4"})
    assert (engine.url.database or "").startswith("veriq_catalog_summary_")
    tables = [
        model.__table__
        for model in (User, Workspace, Resource, ResourceDraft, ResourceVersion, ResourceDependency)
    ]
    try:
        async with engine.begin() as connection:
            await connection.run_sync(lambda sync: Base.metadata.create_all(sync, tables=tables))
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            yield session
    finally:
        await engine.dispose()


async def test_catalog_summaries_are_saved_scoped_distinct_and_paginated(catalog_session):
    session = catalog_session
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
        page["items"][0]["id"] == empty and page["items"][0]["catalogSummary"]["elementCount"] == 0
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
