"""Verify cross-resource version selectors and conversation deep links through real workspaces.

The specified target does not require traversing earlier list pages in the frontend.
"""

from datetime import timedelta
from uuid import UUID, uuid4


from bundle_fixture import seed_bundle, seed_offline_import
from employee_fixture import new_member
from srv.agent.models import AgentHistoryTurnRow
from srv.core.clock import now
from srv.devices.models import RuntimeBindingRow, RuntimeRow
from srv.execution.models import CaseExecutionRow, JobRow, RunRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.optional_values import ABSENT_TIME
from srv.reports.models import ArtifactRow
from srv.resources.models import ResourceRow, ResourceVersionRow
from test_auth import login, setup


async def _workspace(client):
    """Create only the workspace used by this test.

    Later synthetic immutable versions and turns are bound to the current logged-in employee and the same workspace.
    """
    await setup(client)
    await login(client)
    response = await client.post("/api/v1/workspaces", json={"key": "lookup", "name": "Lookup"})
    assert response.status_code == 201
    return response.json()["data"]["id"]


async def test_version_options_direct_page_and_selected_content(site):
    """The options page returns only version summaries, the third page can be read directly.

    The currently selected version's body is fetched separately by exact identifier.
    """
    client, db = site
    workspace = await _workspace(client)
    foreign = await client.post("/api/v1/workspaces", json={"key": "lookup-other", "name": "Other"})
    assert foreign.status_code == 201
    foreign_workspace = foreign.json()["data"]["id"]
    resource_id = str(uuid4())
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {},
            "source": {"kind": "STATIC", "rows": []},
        },
    }
    alias = orm_alias(db.settings)
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]
    actor = f"USER:{owner}"
    ids = [str(uuid4()) for _ in range(31)]

    def seed_versions():
        ResourceRow.objects.using(alias).create(
            business_id=resource_id,
            workspace_id=workspace,
            kind="DATASET",
            key="lookup_data",
            name="Lookup dataset",
            status="PUBLISHED",
            has_latest_version_id=False,
            has_creation_request_hash=False,
            created_by=actor,
            updated_by=actor,
        )
        ResourceVersionRow.objects.using(alias).bulk_create(
            [
                ResourceVersionRow(
                    business_id=identifier,
                    resource_id=resource_id,
                    workspace_id=workspace,
                    kind="DATASET",
                    version_no=number,
                    draft_revision=number,
                    document_json=content,
                    sha256="a" * 64,
                    source_hash="b" * 64,
                    engine_version="test",
                    receipt_id=str(uuid4()),
                    published_by=owner,
                    published_at=now(),
                    created_by=actor,
                    updated_by=actor,
                )
                for number, identifier in enumerate(ids, 1)
            ]
        )

    await run_orm_transaction(alias, seed_versions)
    # Four valid bodies together exceed the desktop 32 MiB response budget; only one explicitly selected
    # body may be requested at a time.
    large = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "1.0",
            "columns": {"value": "string"},
            "rows": [{"key": "one", "values": {"value": "a" * (9 * 1024 * 1024)}}],
        },
    }
    for identifier in ids[:4]:
        await (
            ResourceVersionRow.objects.using(alias)
            .filter(workspace_id=workspace, business_id=identifier)
            .aupdate(document_json=large)
        )

    base = f"/api/v1/workspaces/{workspace}/resource-version-options"
    response = await client.get(base, params={"page": 3, "size": 10, "kind": "DATASET"})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 31 and data["totalPages"] == 4
    assert [row["id"] for row in data["items"]] == ids[20:30]
    assert all("content" not in row for row in data["items"])
    assert data["items"][0]["resourceName"] == "Lookup dataset"
    for page in (1, 2):
        headers = await client.get(
            base, params={"resourceId": resource_id, "page": page, "size": 2}
        )
        assert all(len(item["sha256"]) == 64 for item in headers.json()["data"]["items"])
        assert (
            len(headers.content) < 4096
            and [r["id"] for r in headers.json()["data"]["items"]] == ids[(page - 1) * 2 : page * 2]
        )
    for identifier in (ids[0], ids[3]):
        body = await client.get(
            f"/api/v1/workspaces/{workspace}/resources/{resource_id}/versions/{identifier}"
        )
        assert body.status_code == 200 and body.json()["data"]["content"] == large

    assert (await client.get(base, params={"resourceId": str(uuid4())})).json()["data"][
        "total"
    ] == 0
    selected = await client.get(base + "/" + ids[-1])
    assert selected.status_code == 200, selected.text
    assert selected.json()["data"]["content"] == content
    uppercase = f"/api/v1/workspaces/{workspace.upper()}/resource-version-options/{ids[-1].upper()}"
    assert (await client.get(uppercase)).json()["data"] == selected.json()["data"]
    crossed = await client.get(
        f"/api/v1/workspaces/{foreign_workspace}/resource-version-options/{ids[-1]}"
    )
    assert crossed.status_code == 404 and crossed.json()["code"] == "VERSION_NOT_FOUND"
    found = (await client.get(base, params={"q": ids[-1]})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == ids[-1]
    assert (await client.get(base, params={"kind": "CASE"})).json()["data"]["total"] == 0
    await (
        ResourceRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=resource_id)
        .aupdate(status="ARCHIVED")
    )
    assert (await client.get(base, params={"excludeArchived": "true"})).json()["data"]["total"] == 0
    assert (await client.get(base, params={"excludeArchived": "false"})).json()["data"][
        "total"
    ] == 31
    assert (await client.get(base + "/" + ids[-1])).status_code == 200
    for params in (
        {"excludeArchived": "yes"},
        [("excludeArchived", "true"), ("excludeArchived", "false")],
    ):
        assert (await client.get(base, params=params)).status_code == 400


async def test_exact_turn_lookup_does_not_require_loading_history_pages(site):
    """When the target turn in a notification is on the second history page, it can still be read exactly.

    The turn cannot be read through another conversation identifier.
    """
    client, db = site
    workspace = await _workspace(client)
    base = f"/api/v1/workspaces/{workspace}/agent/sessions"
    response = await client.post(base, json={"title": "Lookup conversation"})
    assert response.status_code == 201
    conversation = response.json()["data"]["id"]
    alias = orm_alias(db.settings)
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]
    actor = f"USER:{owner}"
    ids = [str(uuid4()) for _ in range(31)]
    await AgentHistoryTurnRow.objects.using(alias).abulk_create(
        [
            AgentHistoryTurnRow(
                business_id=identifier,
                session_id=conversation,
                request_id=str(uuid4()),
                created_at=now() + timedelta(seconds=index),
                text=f"Historical {index}",
                status="FAILED",
                has_attempt_id=False,
                has_provider_id=False,
                provider_revision=0,
                has_provider_revision=False,
                has_related_run_id=False,
                has_error_code=False,
                has_attachment_fingerprint=False,
                has_delegation_mode=False,
                has_workspace_capability=False,
                created_by=actor,
                updated_by=actor,
            )
            for index, identifier in enumerate(ids)
        ]
    )
    path = f"{base}/{conversation}/turns"
    exact = await client.get(path + "/" + ids[-1])
    assert exact.status_code == 200, exact.text
    assert exact.json()["data"]["id"] == ids[-1]
    assert exact.json()["data"]["text"] == "Historical 30"
    other = await client.post(base, json={"title": "Other conversation"})
    inaccessible = f"{base}/{other.json()['data']['id']}/turns/{ids[-1]}"
    assert (await client.get(inaccessible)).status_code == 404


async def test_exact_selector_filters_and_distinct_secret_references(site):
    """Exact selection must not degrade into fuzzy search or scan only the first page.

    Credential references are deduplicated, counted, and paginated by the database within the current authorization and
    filter scope.
    """
    client, _ = site
    workspace = await _workspace(client)
    await client.post("/api/v1/workspaces", json={"key": "lookup_other", "name": "Lookup other"})
    found = (await client.get("/api/v1/workspaces", params={"key": "lookup"})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == workspace
    prefix = f"/api/v1/workspaces/{workspace}"
    for key in ("exact", "exact_other"):
        response = await client.post(
            prefix + "/resources",
            json={
                "kind": "DATASET",
                "key": key,
                "name": key,
                "content": {
                    "kind": "DATASET",
                    "document": {
                        "schemaVersion": "2.0",
                        "shape": "TABLE",
                        "fields": {},
                        "source": {"kind": "STATIC", "rows": []},
                    },
                },
            },
        )
        assert response.status_code == 201, response.text
    resources = (await client.get(prefix + "/resources", params={"key": "exact"})).json()["data"]
    assert resources["total"] == 1 and resources["items"][0]["key"] == "exact"
    created = []
    for ref in ("z_secret", "a_secret"):
        response = await client.post(
            prefix + "/credentials",
            json={
                "secretRef": ref,
                "value": {"token": "synthetic"},
                "allowedIdentityIds": ["editor"],
            },
        )
        assert response.status_code == 201, response.text
        created.append(response.json()["data"]["versionId"])
        assert (
            await client.post(
                prefix + f"/credentials/{ref}/versions",
                json={"value": {"token": "rotated"}, "allowedIdentityIds": ["editor"]},
            )
        ).status_code == 201
    credentials = prefix + "/credentials"
    distinct = (await client.get(credentials, params={"distinctRef": "true", "size": 1})).json()[
        "data"
    ]
    assert distinct["total"] == 2 and distinct["totalPages"] == 2
    assert distinct["items"][0]["secretRef"] == "a_secret"
    second = (
        await client.get(credentials, params={"distinctRef": "true", "page": 2, "size": 1})
    ).json()["data"]
    assert second["items"][0]["secretRef"] == "z_secret"
    exact = (await client.get(credentials, params={"versionId": created[0]})).json()["data"]
    assert exact["total"] == 1 and exact["items"][0]["versionId"] == created[0]
    assert (await client.get(credentials, params={"secretRef": "a_secret"})).json()["data"][
        "total"
    ] == 2
    assert (await client.get(credentials)).json()["data"]["total"] == 4
    for path, name, value in (
        ("/resources", "key", "exact"),
        ("/credentials", "versionId", created[0]),
        ("/credentials", "distinctRef", "true"),
    ):
        response = await client.get(prefix + path, params=[(name, value), (name, value)])
        assert response.status_code == 400, response.text


async def test_report_cases_direct_page_and_search_preserve_expiry(site):
    """Report cases go directly to the third page from SQL, and search covers all cases.

    Metadata expiry on another page still closes the entire report.
    """
    from srv.tests.execution.test_lease_mysql import queued_browser_jobs

    client, db = site
    workspace = await _workspace(client)
    jobs = await queued_browser_jobs(client, db, workspace, 31)
    alias = orm_alias(db.settings)
    run_id = (await JobRow.objects.using(alias).aget(business_id=jobs[0])).run_id
    cases = (
        CaseExecutionRow.objects.using(alias).filter(run_id=run_id).order_by("-created_at", "-id")
    )
    ids = [case.business_id async for case in cases]
    base = f"/api/v1/workspaces/{workspace}/runs/{run_id}/report/cases"
    head = await client.get(base.removesuffix("/cases") + "/header")
    assert head.status_code == 200, head.text
    assert "cases" not in head.json()["data"]
    assert head.json()["data"]["statistics"]["caseCount"] == 31
    assert head.json()["data"]["finishedCaseCount"] == 0
    response = await client.get(base, params={"page": 3, "size": 10})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 31 and data["totalPages"] == 4
    assert [row["id"] for row in data["items"]] == ids[20:30]
    found = (await client.get(base, params={"q": ids[-1]})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["id"] == ids[-1]
    # The same existing cases form a historical offline run; after page queries select records, the offline
    # second projection must still preserve the same stable order and complete search scope.

    def mark_historical():
        run = RunRow.objects.using(alias).get(business_id=run_id)
        run.source = "OFFLINE_IMPORT"
        run.save(using=alias, update_fields=["source"])
        bundle = seed_bundle(alias, workspace, run.initiator_user_id)
        seed_offline_import(alias, bundle, run.initiator_user_id, run_id, str(uuid4()), "c" * 64)

    await run_orm_transaction(alias, mark_historical, lock_installation=True)
    offline = await client.get(base, params={"page": 3, "size": 10})
    assert offline.status_code == 200, offline.text
    assert [row["id"] for row in offline.json()["data"]["items"]] == ids[20:30]
    assert (await client.get(base, params={"q": ids[-1]})).json()["data"]["total"] == 1
    row = await cases.aget(business_id=ids[-1])
    await cases.filter(business_id=ids[-1]).aupdate(
        provenance={**row.provenance, "metadataExpiredAt": "2020-01-01T00:00:00Z"}
    )
    expired = await client.get(base, params={"page": 1, "size": 1})
    assert expired.status_code == 410 and expired.json()["code"] == "REPORT_EXPIRED"


def _seed_runtime(alias, workspace, owner, identifier, name, trust, *, online=False):
    """Bind the test device to the current workspace and verified owner.

    Use the real physical presence flag to control online status.
    """
    actor = f"USER:{owner}"
    RuntimeRow.objects.using(alias).create(
        business_id=identifier,
        owner_user_id=owner,
        has_owner_user_id=True,
        has_owner_service_account_id=False,
        name=name,
        location="CONNECTED_LOCAL",
        trust_status=trust,
        capabilities={
            "engineVersion": "0.1.0",
            "os": "linux",
            "arch": "x64",
            "browsers": [],
        },
        created_at=now(),
        has_last_seen_at=online,
        last_seen_at=now() if online else ABSENT_TIME,
        created_by=actor,
        updated_by=actor,
    )
    RuntimeBindingRow.objects.using(alias).create(
        runtime_id=identifier,
        workspace_id=workspace,
        shared_with_workspace=False,
        active=True,
        allow_credential_delivery=False,
        created_by=actor,
        updated_by=actor,
    )


async def test_runtime_status_filter_precedes_count_and_direct_page(site):
    """The recording device selector excludes revoked devices in SQL before counting and paginating.

    It must not hide them only on the current page and miss later available devices.
    """

    client, db = site
    workspace = await _workspace(client)
    alias = orm_alias(db.settings)
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]

    def seed_inventory():
        for index in range(32):
            _seed_runtime(
                alias,
                workspace,
                owner,
                str(UUID(int=index + 1)),
                f"Pick {index}",
                "REVOKED" if index < 26 else "USER_REGISTERED",
                online=True,
            )

    await run_orm_transaction(alias, seed_inventory)
    path = f"/api/v1/workspaces/{workspace}/runtimes"
    response = await client.get(path, params={"excludeStatus": "REVOKED", "page": 3, "size": 2})
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 6 and data["totalPages"] == 3
    assert [item["id"] for item in data["items"]] == [
        str(UUID(int=28)),
        str(UUID(int=27)),
    ]
    assert all(item["status"] == "ONLINE" for item in data["items"])
    earliest = await client.get(
        path,
        params={
            "excludeStatus": "REVOKED",
            "size": 2,
            "sort": "trust:asc,sharing:desc,createdAt:asc",
        },
    )
    assert [item["id"] for item in earliest.json()["data"]["items"]] == [
        str(UUID(int=27)),
        str(UUID(int=28)),
    ]
    detail = await client.get(path + "/" + data["items"][0]["id"])
    assert detail.status_code == 200 and detail.json()["data"] == data["items"][0]
    assert (await client.get(path, params={"excludeStatus": "ONLINE"})).json()["data"][
        "total"
    ] == 26
    for params in (
        {"excludeStatus": "INVALID"},
        [("excludeStatus", "REVOKED"), ("excludeStatus", "ONLINE")],
    ):
        assert (await client.get(path, params=params)).status_code == 400


async def test_runtime_directory_mutations_preserve_owner_consent_and_revoke(site):

    client, db = site
    workspace = await _workspace(client)
    identifier = str(uuid4())
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]
    alias = orm_alias(db.settings)
    await run_orm_transaction(
        alias,
        lambda: _seed_runtime(
            alias,
            workspace,
            owner,
            identifier,
            "Native directory mutation",
            "USER_REGISTERED",
        ),
    )
    route = f"/api/v1/workspaces/{workspace}/runtimes/{identifier}"
    trust = {"trustStatus": "MANAGED", "allowCredentialDelivery": False}
    refusal = await client.put(route + "/trust", json=trust)
    assert refusal.status_code == 403 and refusal.json()["code"] == "OWNER_CONSENT_REQUIRED"
    granted = await client.put(
        route + "/grants",
        json={
            "workspaceId": workspace,
            "userIds": [owner],
            "sharedWithWorkspace": True,
        },
    )
    assert granted.status_code == 200, granted.text
    assert granted.json()["data"]["sharedWithUserIds"] == [owner]
    approved = await client.put(route + "/trust", json=trust)
    assert approved.status_code == 200, approved.text
    delivery = await client.put(
        route + "/credential-delivery", json={"allowCredentialDelivery": True}
    )
    assert delivery.status_code == 200 and delivery.json()["data"]["allowCredentialDelivery"]
    revoked = await client.post(route + "/revoke", json={})
    assert revoked.status_code == 200 and revoked.json()["data"]["status"] == "REVOKED"
    assert not revoked.json()["data"]["allowCredentialDelivery"]
    retried = await client.post(route + "/revoke", json={})
    assert retried.json()["data"] == revoked.json()["data"]
    refused_delivery = await client.put(
        route + "/credential-delivery", json={"allowCredentialDelivery": True}
    )
    assert refused_delivery.status_code == 401
    assert (await client.get(route)).json()["data"] == revoked.json()["data"]


async def test_device_sharing_cannot_remove_requesters_existing_grant(site):
    """Reject direct self-removal before modifying grants, trust, delivery, or the success audit."""
    client, db = site
    workspace = await _workspace(client)
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]
    other = await new_member(client, workspace, role="EXECUTOR")
    identifier = str(uuid4())
    alias = orm_alias(db.settings)
    await run_orm_transaction(
        alias,
        lambda: _seed_runtime(
            alias, workspace, owner, identifier, "Device sharing protection", "USER_REGISTERED"
        ),
    )
    route = f"/api/v1/workspaces/{workspace}/runtimes/{identifier}"
    registered = await client.put(
        route + "/grants",
        json={"workspaceId": workspace, "userIds": [owner, other], "sharedWithWorkspace": True},
    )
    assert registered.status_code == 200, registered.text
    trust = await client.put(
        route + "/trust", json={"trustStatus": "MANAGED", "allowCredentialDelivery": False}
    )
    assert trust.status_code == 200, trust.text
    delivery = await client.put(
        route + "/credential-delivery", json={"allowCredentialDelivery": True}
    )
    assert delivery.status_code == 200, delivery.text
    before = delivery.json()["data"]
    audits = AuditRow.objects.using(alias).filter(
        workspace_id=workspace, target_id=identifier, action="runtime.grants_changed"
    )
    committed = await audits.acount()
    assert committed == 1

    for workspace_shared in (False, True):
        rejected = await client.put(
            route + "/grants",
            json={
                "workspaceId": workspace,
                "userIds": [other],
                "sharedWithWorkspace": workspace_shared,
            },
        )
        assert rejected.status_code == 409, rejected.text
        assert rejected.json()["code"] == "SELF_REMOVAL_FORBIDDEN"
        assert (await client.get(route)).json()["data"] == before
        assert await audits.acount() == committed

    allowed = await client.put(
        route + "/grants",
        json={"workspaceId": workspace, "userIds": [owner], "sharedWithWorkspace": False},
    )
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["data"]["sharedWithUserIds"] == [owner]
    assert await audits.acount() == committed + 1


async def test_native_bundle_metadata_preserves_retention_history(site):
    """The historical catalog can still query expired bundles.

    Direct detail must verify ownership before rejecting an expired archive.
    """

    client, db = site
    workspace = await _workspace(client)
    foreign = await client.post("/api/v1/workspaces", json={"key": "foreign", "name": "Foreign"})
    assert foreign.status_code == 201, foreign.text
    other = foreign.json()["data"]["id"]
    identifier = str(uuid4())
    alias = orm_alias(db.settings)
    owner = (await client.get("/api/v1/account")).json()["data"]["id"]
    bundle = await run_orm_transaction(
        alias, lambda: seed_bundle(alias, workspace, owner, identifier=identifier)
    )
    path = f"/api/v1/workspaces/{workspace}/bundles"
    detail = await client.get(f"{path}/{identifier}")
    assert detail.status_code == 200, detail.text
    data = detail.json()["data"]
    assert data["manifestSha256"] == bundle.manifest_hash
    listed = await client.get(path, params={"q": "valid"})
    assert listed.status_code == 200 and listed.json()["data"]["items"] == [data]
    await (
        ArtifactRow.objects.using(alias)
        .filter(workspace_id=workspace, sha256=bundle.archive_hash)
        .aupdate(expired_at=now(), has_expired_at=True)
    )
    expired = await client.get(f"{path}/{identifier}")
    assert (expired.status_code, expired.json()["code"]) == (410, "BUNDLE_EXPIRED")
    crossed = await client.get(f"/api/v1/workspaces/{other}/bundles/{identifier}")
    assert (crossed.status_code, crossed.json()["code"]) == (404, "BUNDLE_NOT_FOUND")
    assert (await client.get(path)).json()["data"]["items"] == [data]
