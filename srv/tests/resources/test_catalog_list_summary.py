"""Verify element-catalog draft summaries and cross-version reference counts on an independent MySQL.

Then use production HTTP to prove pagination preserves the current workspace scope.
"""

from datetime import datetime, timedelta
from uuid import uuid4

from srv.accounts.models import EmployeeRow
from srv.persistence.optional_values import ABSENT_TIME
from srv.resources.models import (
    ResourceDependencyRow,
    ResourceDraftRow,
    ResourceRow,
    ResourceVersionRow,
)
from srv.workspaces.models import MemberRow, WorkspaceRow
from srv.transport.pagination import Page
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.core.clock import stamp
from srv.resources.services.resource_queries import (
    ResourceFilters,
    catalog_summaries,
    list_resources,
)
from srv.core.validation import validate_api
from employee_fixture import login, setup


def _seed_catalog_versions(alias):
    """Create catalogs in two workspaces and duplicate cross-version references.

    Mark the original draft editor and time to verify the true source of report statistics.
    """
    owner, editor, workspace, outside = [str(uuid4()) for _ in range(4)]
    catalog, empty, foreign_catalog, first, second, foreign_case = [str(uuid4()) for _ in range(6)]
    saved_at = datetime(2026, 12, 1, 2, 30)
    EmployeeRow.objects.using(alias).bulk_create(
        [
            EmployeeRow(
                business_id=identifier,
                email=f"{identifier}@example.test",
                display_name=name,
                created_at=saved_at,
                disabled=False,
                system_admin=False,
                has_oauth_revoked_before=False,
                oauth_revoked_before=ABSENT_TIME,
                updated_by="SYSTEM:TEST",
            )
            for identifier, name in ((owner, "Owner"), (editor, "Editor"))
        ]
    )
    WorkspaceRow.objects.using(alias).bulk_create(
        [
            WorkspaceRow(
                business_id=identifier,
                key=identifier,
                name="Fixture workspace",
                archived=False,
                role_policy={},
                created_at=saved_at,
            )
            for identifier in (workspace, outside)
        ]
    )
    ResourceRow.objects.using(alias).bulk_create(
        [
            ResourceRow(
                business_id=identifier,
                workspace_id=scope,
                kind=kind,
                key=key,
                name=key,
                status=status,
                latest_version_id="",
                has_latest_version_id=False,
                creation_request_hash="",
                has_creation_request_hash=False,
            )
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
    document = {
        "kind": "ELEMENT_CATALOG",
        "document": {"schemaVersion": "1.0", "elements": [{"key": "save"}, {"key": "cancel"}]},
    }
    ResourceDraftRow.objects.using(alias).bulk_create(
        [
            ResourceDraftRow(
                resource_id=identifier,
                workspace_id=scope,
                revision=2,
                document_json=content,
                last_editor_user_id=editor,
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
            ResourceVersionRow.objects.using(alias).create(
                business_id=identifier,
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
    ResourceDependencyRow.objects.using(alias).bulk_create(
        [
            ResourceDependencyRow(
                workspace_id=scope,
                version_id=versions[source, source_number],
                dependency_version_id=versions[target, target_number],
            )
            for scope, source, source_number, target, target_number in (
                (workspace, first, 1, catalog, 1),
                (workspace, first, 2, catalog, 1),
                (workspace, first, 2, catalog, 2),
                (workspace, second, 1, catalog, 2),
                (outside, foreign_case, 1, foreign_catalog, 1),
            )
        ]
    )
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
    alias = orm_alias(db.settings)
    (
        owner,
        editor,
        workspace,
        _,
        catalog,
        empty,
        foreign_catalog,
        first,
        document,
        saved_at,
    ) = await run_orm_transaction(
        alias, lambda: _seed_catalog_versions(alias), lock_installation=True
    )

    def verify_catalog_page():
        summaries = catalog_summaries(alias, workspace, [catalog, empty, foreign_catalog, first])
        assert set(summaries) == {catalog, empty}
        assert summaries[catalog] == {
            "elementCount": 2,
            "referenceCount": 2,
            "lastSavedAt": stamp(saved_at),
            "lastModifiedBy": {"id": editor, "displayName": "Editor"},
        }
        assert summaries[empty]["elementCount"] == summaries[empty]["referenceCount"] == 0
        filters = ResourceFilters(kinds=("ELEMENT_CATALOG",))
        page = list_resources(alias, workspace, Page(page=1, size=1), filters, summaries=True)
        assert (page["total"], page["totalPages"], len(page["items"])) == (2, 2, 1)
        assert (
            page["items"][0]["id"] == empty
            and page["items"][0]["catalogSummary"]["elementCount"] == 0
        )
        assert not validate_api("ResourceDTO", page["items"][0])
        filtered = list_resources(alias, workspace, Page(q="alpha"), filters, summaries=True)
        assert filtered["total"] == 1 and filtered["items"][0]["id"] == catalog
        beyond = list_resources(alias, workspace, Page(page=9, size=1), filters, summaries=True)
        assert beyond["items"] == [] and beyond["total"] == 2

    await run_orm_transaction(alias, verify_catalog_page)
    document["document"]["elements"].append({"key": "extra"})
    await run_orm_transaction(
        alias,
        lambda: (
            ResourceDraftRow.objects.using(alias)
            .filter(resource_id=catalog)
            .update(
                document_json=document,
                last_editor_user_id=owner,
                updated_at=saved_at + timedelta(minutes=1),
            )
        ),
        lock_installation=True,
    )

    changed = (
        await run_orm_transaction(alias, lambda: catalog_summaries(alias, workspace, [catalog]))
    )[catalog]
    assert changed["elementCount"] == 3 and changed["referenceCount"] == 2
    assert changed["lastModifiedBy"] == {"id": owner, "displayName": "Owner"}
    assert changed["lastSavedAt"] == stamp(saved_at + timedelta(minutes=1))


async def test_native_catalog_page_keeps_scoped_counts_and_never_reads_a_draft(site, monkeypatch):
    browser, db = site
    assert (await setup(browser)).status_code == 201
    assert (await login(browser)).status_code == 200
    actor_id = (await browser.get("/api/v1/account")).json()["data"]["id"]
    alias = orm_alias(db.settings)

    def seed_visible_workspace():
        seeded = _seed_catalog_versions(alias)
        MemberRow.objects.using(alias).create(
            workspace_id=seeded[2],
            user_id=actor_id,
            role="OWNER",
            status="ACTIVE",
        )
        return seeded

    _, editor, workspace, outside, catalog, empty, _, _, _, saved_at = await run_orm_transaction(
        alias, seed_visible_workspace, lock_installation=True
    )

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
    newest = (await browser.get(endpoint, params=catalog_filter)).json()["data"]
    assert (newest["total"], newest["items"][0]["id"]) == (2, empty)
    assert newest["items"][0]["catalogSummary"]["referenceCount"] == 0
    second = (await browser.get(endpoint, params={**catalog_filter, "page": 2})).json()["data"]
    assert second["items"][0]["id"] == catalog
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
