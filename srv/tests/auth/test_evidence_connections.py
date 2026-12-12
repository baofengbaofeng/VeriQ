"""Verify workspaces own their evidence inventory and never read back credential material."""

from employee_fixture import client, login, new_member, setup, workspace
from pydantic import SecretStr

from srv.credentials.rekey import rekey
from srv.persistence.django_orm import orm_alias
from srv.quality.evidence_connections import open_connection
from srv.quality.models import EvidenceConnectionRow


async def test_connection_pagination_defaults_bounds_and_workspace_scope(site, tmp_path):
    """Check default and explicit query parameters against an independently populated workspace."""
    web, db = site
    assert (await setup(web)).status_code == 201
    assert (await login(web)).status_code == 200
    scope = await workspace(web, "connection-pages")
    other = await workspace(web, "outside-pages")
    db.settings.quality_log_roots = [str(tmp_path.resolve())]
    root = f"/api/v1/workspaces/{scope}/quality/evidence-connections"
    ids = []
    for number in range(27):
        destination = root.replace(scope, other) if number == 26 else root
        created = await web.post(
            destination,
            json={
                "kind": "LOCAL",
                "name": f"Log {number}",
                "enabled": True,
                "settings": {"paths": [str(tmp_path / "app.log")]},
            },
        )
        assert created.status_code == 201, created.text
        if number < 26:
            ids.append(created.json()["data"]["id"])
    ids.reverse()
    for query, page, size, expected in [
        ({}, 1, 25, ids[:25]),
        ({"page": 2}, 2, 25, ids[25:]),
        ({"size": 100}, 1, 100, ids),
    ]:
        response = await web.get(root, params=query)
        assert response.status_code == 200, response.text
        data = response.json()["data"]
        assert (data["page"], data["size"], data["total"]) == (page, size, 26)
        assert [row["id"] for row in data["items"]] == expected
    for query, code in [
        ("page=0", "INVALID_PAGE"),
        ("size=0", "INVALID_PAGE"),
        ("size=101", "INVALID_PAGE"),
        ("page=1&page=2", "INVALID_FILTER"),
        ("size=25&size=100", "INVALID_FILTER"),
    ]:
        rejected = await web.get(f"{root}?{query}")
        assert rejected.status_code == 400 and rejected.json()["code"] == code


async def test_workspace_manages_several_scoped_connections_and_write_only_credentials(
    site, tmp_path
):
    web, db = site
    assert (await setup(web)).status_code == 201
    assert (await login(web)).status_code == 200
    scope = await workspace(web, "connections")
    other = await workspace(web, "other-connections")
    await new_member(web, scope)
    db.settings.quality_log_roots = [str(tmp_path.resolve())]
    db.settings.quality_evidence_https_origins = ["https://git.example"]
    root = f"/api/v1/workspaces/{scope}/quality/evidence-connections"
    local = {
        "name": "Application logs",
        "kind": "LOCAL",
        "enabled": True,
        "settings": {"paths": [str(tmp_path / "app.log"), str(tmp_path / "jobs.log")]},
    }
    for file in ("app.log", "jobs.log"):
        (tmp_path / file).write_text("")
    created = await web.post(root, json=local)
    assert created.status_code == 201, created.text
    logs = created.json()["data"]
    assert logs["settings"] == local["settings"] and not logs["credentialConfigured"]
    assert (await web.post(root + f"/{logs['id']}/check", json={})).json()["data"]["status"] == "OK"

    git = {
        "name": "Private source",
        "kind": "GIT",
        "enabled": True,
        "settings": {
            "url": "https://git.example/acme/service.git",
            "branch": "release/current",
            "role": "SOURCE",
            "auth": "HTTPS_TOKEN",
        },
        "secret": "synthetic-veriq-token",
    }
    created = await web.post(root, json=git)
    assert created.status_code == 201, created.text
    saved = created.json()["data"]
    assert "synthetic-veriq-token" not in created.text and saved["credentialConfigured"]
    assert (await web.get(root, params={"group": "LOG", "size": 1})).json()["data"]["items"] == [
        logs
    ]
    assert (await web.get(root.replace(scope, other))).json()["data"]["total"] == 0
    item = f"{root}/{saved['id']}"
    assert (
        await web.put(item.replace(scope, other), json={**git, "revision": 1})
    ).status_code == 404
    async with client(web, "member@example.com") as viewer:
        assert (await viewer.get(root)).status_code == 403

    edit = {k: v for k, v in git.items() if k != "secret"}
    edit["settings"] = {**git["settings"], "branch": "main"}
    result = await web.put(item, json={**edit, "revision": 1})
    assert result.status_code == 200 and result.json()["data"]["credentialConfigured"]
    assert (await web.put(item, json={**edit, "revision": 1})).status_code == 409
    edit["settings"] = {**edit["settings"], "url": "https://git.example/acme/different.git"}
    rejected = await web.put(item, json={**edit, "revision": 2})
    assert rejected.status_code == 400
    assert rejected.json()["code"] == "EVIDENCE_CONNECTION_CREDENTIAL_REQUIRED"

    db.settings.quality_evidence_https_origins = []
    current = result.json()["data"]
    disabled = await web.put(
        item,
        json={**edit, "settings": current["settings"], "revision": 2, "enabled": False},
    )
    assert disabled.status_code == 200 and not disabled.json()["data"]["enabled"]

    stored = EvidenceConnectionRow.objects.using(orm_alias(db.settings)).filter(
        business_id=saved["id"]
    )
    version = (await stored.aget()).credential_version
    rotated = db.settings.model_copy(
        update={
            "master_key_id": "rotated-evidence",
            "master_key": SecretStr("f1" * 32),
            "previous_master_keys": {db.settings.master_key_id: db.settings.master_key},
        }
    )
    assert (await rekey(db, rotated, services_stopped=True, limit=10))["processedCount"] == 1
    row = await stored.aget()
    assert row.key_id == "rotated-evidence" and row.credential_version == version
    current_key_only = rotated.model_copy(update={"previous_master_keys": {}})
    assert open_connection(current_key_only, row).secret == git["secret"]


async def test_collection_keeps_good_sources_and_shows_their_names(site, tmp_path):
    from uuid import uuid4
    import json

    from execution_fixture import plan_fixture

    from srv.core.clock import now, stamp

    web, db, scope, _, plan = await plan_fixture(site)
    db.settings.quality_log_roots = [str(tmp_path.resolve())]
    root = f"/api/v1/workspaces/{scope}"
    trigger = await web.post(
        root + f"/execution-plans/{plan['id']}/trigger",
        json={},
        headers={"Idempotency-Key": str(uuid4())},
    )
    assert trigger.status_code == 202, trigger.text
    run = trigger.json()["data"]["runId"]
    event = {
        "timestamp": stamp(now()),
        "veriqRunId": run,
        "level": "ERROR",
        "service": "checkout",
    }
    for name, message in (("app", "application"), ("jobs", "background"), ("billing", "payment")):
        (tmp_path / name).write_text(json.dumps({**event, "message": message}) + "\n")
    for name, files in [
        ("Application", ["app", "jobs"]),
        ("Billing", ["billing"]),
        ("Unavailable", ["missing"]),
    ]:
        result = await web.post(
            root + "/quality/evidence-connections",
            json={
                "kind": "LOCAL",
                "name": name,
                "enabled": True,
                "settings": {"paths": [str(tmp_path / item) for item in files]},
            },
        )
        assert result.status_code == 201, result.text
    path = root + f"/runs/{run}/system-logs"
    for saved in (3, 0):
        response = await web.post(path + "/collect", json={})
        assert response.status_code == 200, response.text
        assert response.json()["data"] == {"matched": 3, "saved": saved, "failedSources": 1}
    rows = (await web.get(path)).json()["data"]["items"]
    assert {(row["sourceName"], row["message"]) for row in rows} == {
        ("Application", "application"),
        ("Application", "background"),
        ("Billing", "payment"),
    }


async def test_elk_authentication_preserves_legacy_and_requires_new_recipient_secret(site):
    web, db = site
    assert (await setup(web)).status_code == 201
    assert (await login(web)).status_code == 200
    scope = await workspace(web, "elk-auth")
    db.settings.quality_evidence_https_origins = ["https://elk.example"]
    root = f"/api/v1/workspaces/{scope}/quality/evidence-connections"
    settings = {"url": "https://elk.example", "indices": ["application"]}
    original = {
        "name": "Read application events",
        "kind": "ELK",
        "enabled": True,
        "settings": settings,
    }
    legacy = await web.post(root, json={**original, "secret": "synthetic-api-key"})
    assert legacy.status_code == 201, legacy.text
    legacy = legacy.json()["data"]
    item = f"{root}/{legacy['id']}"
    explicit_key = {**original, "settings": {**settings, "auth": "API_KEY"}, "revision": 1}
    saved = await web.put(item, json=explicit_key)
    assert saved.status_code == 200 and saved.json()["data"]["credentialConfigured"]
    basic = {
        **original,
        "settings": {**settings, "auth": "BASIC", "username": "reader"},
        "revision": 2,
    }
    rejected = await web.put(item, json=basic)
    assert (
        rejected.status_code == 400
        and rejected.json()["code"] == "EVIDENCE_CONNECTION_CREDENTIAL_REQUIRED"
    )
    password = "synthetic secret:pass"
    enabled = await web.put(item, json={**basic, "secret": password})
    assert enabled.status_code == 200 and password not in enabled.text
    old_client = await web.put(item, json={**original, "revision": 3})
    assert (
        old_client.status_code == 200 and old_client.json()["data"]["settings"] == basic["settings"]
    )
    changed_user = {**basic["settings"], "username": "another-reader"}
    rejected = await web.put(item, json={**basic, "settings": changed_user, "revision": 4})
    assert (
        rejected.status_code == 400
        and rejected.json()["code"] == "EVIDENCE_CONNECTION_CREDENTIAL_REQUIRED"
    )
    disabled_auth = await web.put(
        item,
        json={**original, "settings": {**settings, "auth": "NONE"}, "revision": 4, "secret": None},
    )
    assert (
        disabled_auth.status_code == 200
        and not disabled_auth.json()["data"]["credentialConfigured"]
    )


async def test_database_connections_bind_environment_fields_recipient_and_revision(site):
    """Bypass the browser and compare connection state and successful domain audit after rejection."""
    from srv.operations.models import AuditRow
    from srv.tests.resources.test_publish import create

    web, db = site
    await setup(web)
    await login(web)
    scope = await workspace(web, "database-evidence")
    other = await workspace(web, "outside-database-evidence")
    from pathlib import Path
    import json

    env = json.loads(
        (
            Path(__file__).resolve().parents[3]
            / "fixtures/sample-workspace/assets/environment.json"
        ).read_bytes()
    )
    resource = (await create(web, scope, "test-environment", env)).rsplit("/", 1)[1]
    outside = (await create(web, other, "other-environment", env)).rsplit("/", 1)[1]
    db.settings.quality_evidence_database_targets = ["MYSQL://db.example:3306/orders"]
    root = f"/api/v1/workspaces/{scope}/quality/evidence-connections"
    audit = AuditRow.objects.using(orm_alias(db.settings)).filter(
        workspace_id=scope, action__startswith="workspace.evidence_connection."
    )
    obj = {
        "name": "payments",
        "key": "runId",
        "fields": ["status", "email"],
        "maskedFields": ["email"],
    }
    rule = {"name": "Paid", "object": "payments", "field": "status", "expected": "paid"}
    settings = {
        "engine": "MYSQL",
        "host": "db.example",
        "port": 3306,
        "database": "orders",
        "username": "report_reader",
        "environmentId": resource,
        "objects": [obj],
        "rules": [rule],
        "allowExploration": False,
    }
    body = {"name": "Staging database", "kind": "DATABASE", "enabled": True, "settings": settings}
    saved = await web.post(root, json={**body, "secret": "synthetic evidence password"})
    assert saved.status_code == 201, saved.text
    data = saved.json()["data"]
    assert data["credentialConfigured"] and "synthetic evidence password" not in saved.text
    for change, status in [
        ({"host": "other.example"}, 400),
        ({"port": "3306"}, 400),
        ({"sql": "SELECT 1"}, 400),
        ({"environmentId": outside}, 404),
        ({"rules": [{**rule, "field": "email"}]}, 400),
        ({"objects": [{**obj, "key": "runId()"}]}, 400),
        ({"objects": [{**obj, "tenantField": "tenant"}]}, 400),
        ({"objects": [{**obj, "maskedFields": ["unknown"]}]}, 400),
        ({"rules": [{**rule, "object": "other"}]}, 400),
        ({"username": "new_reader"}, 400),
    ]:
        denied = await web.put(
            f"{root}/{data['id']}", json={**body, "revision": 1, "settings": {**settings, **change}}
        )
        assert denied.status_code == status, denied.text
    assert (await web.get(root, params={"kind": "DATABASE"})).json()["data"]["items"] == [data]
    assert await audit.acount() == 1
    item = f"{root}/{data['id']}"
    rotated = {
        **body,
        "settings": {**settings, "username": "new_reader"},
        "revision": 1,
        "secret": "new password",
    }
    assert (await web.put(item, json=rotated)).status_code == 200
    assert (await web.put(item, json=rotated)).status_code == 409
    assert await audit.acount() == 2
