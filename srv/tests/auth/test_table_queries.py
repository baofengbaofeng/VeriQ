"""Use real authorized endpoints to verify temporary working-copy backend page queries, full search scope.

Revision contention, and independent lifecycle.
"""

import asyncio
from datetime import timedelta
from hashlib import sha256
from importlib.util import find_spec
from threading import Event
from uuid import uuid4

import pytest
from django.db import connections
from django.db.models.functions import Now

from test_auth import login, setup
from srv.operations.models import AuditRow
from srv.persistence.django_orm import (
    orm_alias,
    run_orm_connection,
    run_orm_transaction,
)
from srv.resources.models import ResourceDraftRow
from srv.table_queries.models import TableQueryContextRow, TableQueryValueRow
from srv.table_queries.services.table_query import cleanup_table_queries


async def _context(client):
    """Establish a user-private table-query context through normal login and workspace-creation paths.

    Test values contain only synthetic field mappings.
    """
    await setup(client)
    await login(client)
    workspace = await client.post(
        "/api/v1/workspaces", json={"key": "table-query", "name": "Query workspace"}
    )
    assert workspace.status_code == 201
    workspace_id = workspace.json()["data"]["id"]
    base = f"/api/v1/workspaces/{workspace_id}/table-queries"
    rows = [
        {
            "id": f"field-{index}",
            "value": {
                "header": f"Field {index}",
                "field": f"col_{index}",
                "type": "string",
            },
        }
        for index in range(61)
    ]
    response = await client.post(base, json={"kind": "IMPORT_MAPPING", "rows": rows})
    assert response.status_code == 201, response.text
    return base, response.json()["data"], rows


async def test_temporary_query_pages_and_search_entire_snapshot(site):
    """Read the third page directly and search for records beyond the first screen.

    Counts are determined by the same authorized working copy, and special wildcards match literal text.
    """
    client, _ = site
    base, context, _ = await _context(client)
    path = base + "/" + context["id"]
    page = await client.get(path, params={"page": 3, "size": 20, "revision": 1})
    assert page.status_code == 200, page.text
    data = page.json()["data"]
    assert data["page"] == 3 and data["size"] == 20
    assert data["total"] == 61 and data["totalPages"] == 4
    assert [item["id"] for item in data["items"]] == [f"field-{index}" for index in range(40, 60)]
    found = (await client.get(path, params={"q": "COL_60", "revision": 1})).json()["data"]
    assert found["page"] == 1 and found["size"] == 25
    assert found["total"] == 1 and found["items"][0]["id"] == "field-60"
    empty = (await client.get(path, params={"q": "%", "revision": 1})).json()["data"]
    assert empty["items"] == [] and empty["totalPages"] == 0
    outside = (await client.get(path, params={"page": 99, "revision": 1})).json()["data"]
    assert outside["page"] == 99 and outside["items"] == [] and outside["total"] == 61
    for params in ({"page": 0}, {"size": 101}, {"size": "1.5"}, {"page": "true"}):
        invalid = await client.get(path, params={**params, "revision": 1})
        assert invalid.status_code == 400


async def test_temporary_query_revisions_delete_and_source_isolation(site):
    """Replacing a temporary table can only advance its private revision number; queries.

    Writes on an old revision are rejected, and closing the session creates or modifies no resource draft.
    """
    client, db = site
    base, context, rows = await _context(client)
    path = base + "/" + context["id"]
    replaced = await client.put(path, json={"revision": 1, "rows": rows[:2]})
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["data"]["revision"] == 2
    for request in (
        client.get(path, params={"revision": 1}),
        client.put(path, json={"revision": 1, "rows": []}),
    ):
        response = await request
        assert response.status_code == 409
    assert not await ResourceDraftRow.objects.using(orm_alias(db.settings)).aexists()
    closed = await client.delete(path)
    assert closed.status_code == 204 and closed.content == b""
    assert (await client.get(path, params={"revision": 2})).status_code == 404


@pytest.mark.skipif(
    find_spec("MySQLdb") is None, reason="Requires the production Django ORM driver"
)
async def test_native_replacement_releases_revision_lock_with_matching_rows(site, monkeypatch):
    from srv.table_queries import native_queries

    client, _ = site
    base, context, rows = await _context(client)
    path = f"{base}/{context['id']}"
    loop = asyncio.get_running_loop()
    writing, reading = asyncio.Event(), asyncio.Event()
    release = Event()
    save, locked_context = native_queries._save, native_queries._locked_context

    def wait_to_commit(request, context, *fields):
        save(request, context, *fields)
        if request.method == "PUT":
            loop.call_soon_threadsafe(writing.set)
            assert release.wait(10)

    def observe_read(request, *args, **kwargs):
        if request.method == "GET":
            loop.call_soon_threadsafe(reading.set)
        return locked_context(request, *args, **kwargs)

    monkeypatch.setattr(native_queries, "_save", wait_to_commit)
    monkeypatch.setattr(native_queries, "_locked_context", observe_read)
    writer = asyncio.create_task(client.put(path, json={"revision": 1, "rows": rows[-2:]}))
    try:
        await asyncio.wait_for(writing.wait(), 10)
        reader = asyncio.create_task(client.get(path, params={"revision": 2, "page": 1}))
        await asyncio.wait_for(reading.wait(), 10)
    finally:
        release.set()
    written, read = await asyncio.gather(writer, reader)
    assert written.status_code == 200, written.text
    assert read.status_code == 200, read.text
    assert read.json()["data"]["items"] == rows[-2:]

    store = native_queries._store

    def fail_after_inserting(request, identifier, prepared):
        store(request, identifier, prepared)
        raise RuntimeError("Temporary write failed after row insertion")

    monkeypatch.setattr(native_queries, "_store", fail_after_inserting)
    failure = await client.put(path, json={"revision": 2, "rows": rows[:3]})
    assert failure.status_code == 500
    restored = await client.get(path, params={"revision": 2})
    assert restored.status_code == 200, restored.text
    assert restored.json()["data"]["items"] == rows[-2:]


@pytest.mark.skipif(
    find_spec("MySQLdb") is None, reason="Requires the production Django ORM driver"
)
async def test_native_disconnect_rolls_back_uncommitted_context_and_audits(site, monkeypatch):
    from srv.table_queries import native_queries, table_query_drf
    from srv.transport.native_control import native_state

    client, db = site
    base, context, rows = await _context(client)
    loop = asyncio.get_running_loop()
    wrote = asyncio.Event()
    entered = asyncio.Event()
    store = native_queries._store
    create = table_query_drf.TableQueryCollection.post
    abandoned: list[str] = []

    def observe_other(view, request, workspace_id):
        if request.headers.get("X-Test-Live-Request"):
            loop.call_soon_threadsafe(entered.set)
        return create(view, request, workspace_id)

    def wait_for_disconnect(request, identifier, prepared):
        store(request, identifier, prepared)
        if request.headers.get("X-Test-Live-Request"):
            return
        abandoned.append(identifier)
        loop.call_soon_threadsafe(wrote.set)
        disconnected = native_state(request).disconnect
        assert disconnected is not None and disconnected.wait(10)

    monkeypatch.setattr(native_queries, "_store", wait_for_disconnect)
    monkeypatch.setattr(table_query_drf.TableQueryCollection, "post", observe_other)
    pending = asyncio.create_task(client.post(base, json={"kind": "IMPORT_MAPPING", "rows": rows}))
    other = None
    try:
        await asyncio.wait_for(wrote.wait(), 10)
        other = asyncio.create_task(
            client.post(
                base,
                json={"kind": "IMPORT_MAPPING", "rows": rows[:1]},
                headers={"X-Test-Live-Request": "1"},
            )
        )
        await asyncio.wait_for(entered.wait(), 10)
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)
        if other is not None:
            success = await other
    assert success.status_code == 201, success.text
    created = success.json()["data"]
    listed = await client.get(f"{base}/{created['id']}", params={"revision": created["revision"]})
    assert listed.json()["data"]["items"] == rows[:1]

    alias = orm_alias(db.settings)
    async with asyncio.timeout(10):
        events = AuditRow.objects.using(alias)
        while True:
            actor = (
                await events.filter(
                    workspace_id=base.split("/")[4],
                    action="http.cookie.499.post.table-queries",
                )
                .values_list("actor_id", flat=True)
                .afirst()
            )
            if actor:
                done = await events.aget(business_id=success.headers["X-Request-Id"])
                assert done.action == "http.cookie.201.post.table-queries"
                contexts = TableQueryContextRow.objects.using(alias)
                assert not await contexts.filter(business_id=abandoned[0]).aexists()
                assert (
                    not await TableQueryValueRow.objects.using(alias)
                    .filter(query_id=abandoned[0])
                    .aexists()
                )
                assert (await contexts.aget(business_id=context["id"])).user_id == actor
                break
            await asyncio.sleep(0.05)


async def test_close_and_expiry_remove_private_rows_without_database_cascade(site):

    from srv.core.clock import now

    client, db = site
    base, context, rows = await _context(client)
    alias = orm_alias(db.settings)

    def remove_parent_cascade():
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT constraint_name FROM information_schema.referential_constraints "
                "WHERE constraint_schema = DATABASE() AND table_name = 'veriq_table_query_rows' "
                "AND referenced_table_name = 'veriq_table_queries' AND delete_rule = 'CASCADE'"
            )
            names = cursor.fetchall()
            if names:
                [(name,)] = names
                assert name.replace("_", "").isalnum()
                cursor.execute(
                    f"ALTER TABLE veriq_table_query_rows DROP FOREIGN KEY {connection.ops.quote_name(name)}"
                )

    await run_orm_connection(alias, remove_parent_cascade)

    other = await client.post(base, json={"kind": "IMPORT_MAPPING", "rows": rows[:2]})
    assert other.status_code == 201
    expired_id = other.json()["data"]["id"]

    async def row_count(identifier):
        return await TableQueryValueRow.objects.using(alias).filter(query_id=identifier).acount()

    assert await row_count(context["id"]) == len(rows)
    assert (await client.delete(f"{base}/{context['id']}")).status_code == 204
    assert await row_count(context["id"]) == 0
    assert await row_count(expired_id) == 2
    await (
        TableQueryContextRow.objects.using(alias)
        .filter(business_id=expired_id)
        .aupdate(expires_at=now())
    )
    assert await run_orm_transaction(alias, lambda: cleanup_table_queries(alias)) == 1
    assert await row_count(expired_id) == 0


async def test_temporary_query_expiry_and_foreign_context_denied(site):
    """Another workspace cannot access an existing context; after server-side expiry, reads are rejected.

    Bounded cleanup deletes the corresponding temporary records.
    """
    client, db = site
    base, context, _ = await _context(client)
    workspace = await client.post(
        "/api/v1/workspaces", json={"key": "other-query", "name": "Other workspace"}
    )
    other = f"/api/v1/workspaces/{workspace.json()['data']['id']}/table-queries/{context['id']}"
    assert (await client.get(other, params={"revision": 1})).status_code == 404
    alias = orm_alias(db.settings)
    await (
        TableQueryContextRow.objects.using(alias)
        .filter(business_id=context["id"])
        .aupdate(expires_at=Now() - timedelta(seconds=1))
    )
    assert (await client.get(base + "/" + context["id"], params={"revision": 1})).status_code == 410

    assert await run_orm_transaction(alias, lambda: cleanup_table_queries(alias)) == 1
    assert not await TableQueryContextRow.objects.using(alias).aexists()
    assert not await TableQueryValueRow.objects.using(alias).aexists()


async def test_import_preflight_is_authoritative_for_candidate_fields_and_rows(site):
    """Even when the client submits a serializable candidate, the backend still independently checks types.

    Missing values, duplicate row keys, and tree parent chains, blocking invalid imports.
    """
    client, _ = site
    base, _, _ = await _context(client)
    path = base + "/import-preview"
    dataset = {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {"amount": {"type": "integer", "required": True, "nullable": False}},
        "source": {
            "kind": "STATIC",
            "rows": [{"key": "a", "values": {"amount": "wrong"}}],
        },
    }
    columns = [{"header": "Amount", "field": "amount", "type": "integer"}]
    response = await client.post(path, json={"dataset": dataset, "columns": columns})
    assert response.status_code == 200, response.text
    assert response.json()["data"]["issues"] == [
        {"row": 1, "field": "amount", "code": "DATASET_FIELD_TYPE_MISMATCH"}
    ]
    dataset["source"]["rows"] = [{"key": "a", "values": {"amount": 2}}]
    accepted = await client.post(path, json={"dataset": dataset, "columns": columns})
    assert accepted.status_code == 200
    assert accepted.json()["data"] == {"issues": []}
    dataset["source"]["rows"].append({"key": "a", "values": {"amount": 3}})
    duplicate = (await client.post(path, json={"dataset": dataset, "columns": columns})).json()[
        "data"
    ]
    assert duplicate["issues"][0]["code"] == "DATASET_DUPLICATE_ROW_KEY"


async def test_expiry_cleanup_does_not_delete_a_concurrently_renewed_context(site, monkeypatch):
    """While the real page transaction holds the lock, verify expiry cleanup skips this row.

    The query then completes renewal and preserves its data.
    """
    from srv.core.clock import now
    from srv.table_queries import native_queries
    from srv.table_queries.services import table_query

    client, db = site
    base, context, _ = await _context(client)
    expiry = now() + timedelta(seconds=10)
    alias = orm_alias(db.settings)
    contexts = TableQueryContextRow.objects.using(alias)
    await contexts.filter(business_id=context["id"]).aupdate(expires_at=expiry)
    locked, released = asyncio.Event(), Event()
    loop = asyncio.get_running_loop()
    query_page = native_queries._page

    def read_while_locked(*args):
        """Pause after the production page query has locked the context.

        Wait for the independent cleanup transaction to commit.
        """
        loop.call_soon_threadsafe(locked.set)
        assert released.wait(timeout=20)
        return query_page(*args)

    monkeypatch.setattr(native_queries, "_page", read_while_locked)
    reading = asyncio.create_task(client.get(f"{base}/{context['id']}", params={"revision": 1}))
    try:
        await asyncio.wait_for(locked.wait(), timeout=10)
        monkeypatch.setattr(table_query, "now", lambda: expiry + timedelta(seconds=1))
        alias = orm_alias(db.settings)
        assert (
            await run_orm_transaction(
                alias, lambda: cleanup_table_queries(alias), read_committed=True
            )
            == 0
        )
    finally:
        released.set()
        response = await reading
    assert response.status_code == 200
    assert response.json()["data"]["total"] == 61
    assert (await contexts.aget(business_id=context["id"])).expires_at > expiry


def test_query_transport_preserves_existing_ten_mib_dataset_capacity():
    """Private stable row identifiers and position wrapping must not shrink the browsable range of the original.

    Ten-MiB business body; a legal draft near the original limit can still establish a temporary query.
    """
    from srv.core.contracts import canonical_bytes
    from srv.table_queries.services.table_query import prepare_temporary_rows

    source = [{"key": f"row_{i}", "values": {"text": "x" * 980}} for i in range(10000)]
    dataset = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {"text": {"type": "string", "required": True, "nullable": False}},
            "source": {"kind": "STATIC", "rows": source},
        },
    }
    assert len(canonical_bytes(dataset)) < 10 * 1024 * 1024
    wrapped = [
        {"id": str(uuid4()), "value": {"row": row, "index": i}} for i, row in enumerate(source)
    ]
    assert len(canonical_bytes(wrapped)) > 10 * 1024 * 1024
    prepared, size = prepare_temporary_rows("DATASET_ROWS", wrapped)
    assert len(prepared) == len(source) and size == len(canonical_bytes(wrapped))


async def test_preflight_rejects_unhashable_shape_without_internal_error(site):
    """The untrusted shape in JsonObject may be an array or object.

    Business preflight should return a locating diagnostic instead of 500.
    """
    client, _ = site
    base, _, _ = await _context(client)
    for shape in ([], {}):
        response = await client.post(
            base + "/import-preview",
            json={
                "dataset": {
                    "schemaVersion": "2.0",
                    "shape": shape,
                    "fields": {},
                    "source": {"kind": "STATIC", "rows": []},
                },
                "columns": [],
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["data"]["issues"][0]["code"] == "SCHEMA_VIOLATION"


async def test_application_starts_cleanup_without_new_table_context(site):
    """After application restart, the expiry-cleanup scheduler must start immediately even without any new.

    Working-copy request; bodies left by the previous process cannot remain in the database indefinitely.
    """
    from srv.config.asgi import make_asgi_app
    from srv.config.settings import Settings

    _, db = site
    app = make_asgi_app(
        Settings(
            database_url=db.settings.database_url,
            environment="development",
            public_url="http://127.0.0.1:23328",
            master_key="a" * 64,
            signing_key="b" * 64,
        ),
        db,
    )
    sweeper = app.components["table_query_sweeper"]
    try:
        assert sweeper.is_running()
    finally:
        await app.close()


async def test_large_legal_dataset_query_transport_and_business_limit(site):
    """Real HTTP accepts legal body wrapping near ten MiB.

    Business preflight still rejects candidates exceeding the body limit.
    """
    from srv.core.contracts import canonical_bytes

    client, _ = site
    base, _, _ = await _context(client)
    source = [{"key": f"row_{i}", "values": {"text": "x" * 980}} for i in range(10000)]
    dataset = {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {"text": {"type": "string", "required": True, "nullable": False}},
        "source": {"kind": "STATIC", "rows": source},
    }
    assert len(canonical_bytes({"kind": "DATASET", "document": dataset})) < 10 * 1024 * 1024
    wrapped = [
        {"id": str(uuid4()), "value": {"row": row, "index": i}} for i, row in enumerate(source)
    ]
    response = await client.post(base, json={"kind": "DATASET_ROWS", "rows": wrapped}, timeout=60)
    assert response.status_code == 201, response.text
    context = response.json()["data"]
    page = await client.get(base + "/" + context["id"], params={"revision": 1, "page": 400})
    assert page.status_code == 200, page.text
    result = page.json()["data"]
    assert result["total"] == 10000 and result["items"][-1]["value"]["row"]["key"] == "row_9999"
    dataset["source"]["rows"] = [{"key": "too_large", "values": {"text": "x" * (10 * 1024 * 1024)}}]
    invalid = await client.post(
        base + "/import-preview", json={"dataset": dataset, "columns": []}, timeout=60
    )
    assert invalid.status_code == 200, invalid.text
    assert invalid.json()["data"]["issues"][0]["code"] == "DATASET_SIZE_LIMIT"


def test_search_projection_rejects_utf8_beyond_mediumtext_capacity():
    """Limit the single-row search projection by encoded bytes.

    A multibyte body that passes the working-copy total budget cannot then make the database write fail.
    """
    import pytest
    from srv.core.problem import Problem
    from srv.table_queries.services.table_query import prepare_temporary_rows

    rows = [{"id": "message", "value": {"cells": [{"text": "界" * 5592406, "html": ""}]}}]
    with pytest.raises(Problem) as error:
        prepare_temporary_rows("MESSAGE_TABLE", rows)
    assert error.value.status == 413 and error.value.code == "BODY_TOO_LARGE"
    rows[0]["value"]["cells"][0]["text"] = "界" * 5592405
    prepared, _ = prepare_temporary_rows("MESSAGE_TABLE", rows)
    assert len(prepared[0]["search_text"].encode("utf-8")) == 16777215


async def test_editor_choices_scopes_page_and_revision(site):
    """In real HTTP, each query fully declares steps and their network listeners.

    Exact selection must also satisfy the same scope.
    """
    client, _ = site
    base, _, _ = await _context(client)
    steps = [
        {
            "id": f"s{i}",
            "observers": [
                {"kind": "newPage", "pageKey": f"view{i}"},
                {"id": f"net{i}"},
            ],
        }
        for i in range(3)
    ]
    source = {
        "fields": {f"col{i}": "string" for i in range(55)},
        "variables": {"x": "string"},
        "steps": steps,
    }
    body = {"kind": "EDITOR_CHOICES", "rows": [{"id": "editor", "value": source}]}
    created = await client.post(base, json=body)
    assert created.status_code == 201, created.text
    path = base + "/" + created.json()["data"]["id"]

    async def choices(field, **params):
        resp = await client.get(path, params={"revision": 1, "choiceField": field, **params})
        assert resp.status_code == 200, resp.text
        return resp.json()["data"]

    last = await choices("bindings", page=3, size=25)
    assert last["total"] == 56 and last["items"][-1]["value"] == "{{vars.x}}"
    assert (await choices("bindings", q="col45"))["total"] == 1
    assert (await choices("bindings", exactChoice="{{data.col43}}"))["items"][0][
        "value"
    ] == "{{data.col43}}"
    assert (await choices("checkpoints", exactChoice="s2"))["total"] == 1
    assert (await choices("pages", stepIndex=1, exactChoice="view1"))["total"] == 0
    assert (await choices("afterPages", stepIndex=1, exactChoice="view1"))["total"] == 1
    assert [x["value"] for x in (await choices("sources", stepIndex=2))["items"]] == [
        "request:net2",
        "response:net2",
    ]
    assert (await choices("requests", stepIndex=2, exactChoice="response:net2"))["total"] == 0
    for params in (
        {},
        {"choiceField": "oops"},
        {"choiceField": "network"},
        {"choiceField": "pages", "stepIndex": 3},
        {"choiceField": "bindings", "stepIndex": "1"},
    ):
        assert (await client.get(path, params={"revision": 1, **params})).status_code == 400
    assert (await client.put(path, json={"revision": 1, "rows": body["rows"]})).status_code == 200
    assert (
        await client.get(path, params={"revision": 1, "choiceField": "bindings"})
    ).status_code == 409
    other = await client.post("/api/v1/workspaces", json={"key": "other-editor", "name": "other"})
    foreign = (
        base.replace(base.split("/")[4], other.json()["data"]["id"])
        + "/"
        + created.json()["data"]["id"]
    )
    assert (
        await client.get(foreign, params={"revision": 2, "choiceField": "bindings"})
    ).status_code == 404


async def test_http_parameter_declarations_and_form_rows_use_revision_pages(site):
    """HTTP parameter references must locate off-page names exactly under the current private revision.

    Generic form projection allows only business identifiers and search fields.
    """
    client, _ = site
    base, _, _ = await _context(client)
    names = {f"parameter_{i}": "string" for i in range(35)}
    payload = {
        "kind": "EDITOR_CHOICES",
        "rows": [{"id": "editor", "value": {"parameters": names}}],
    }
    created = await client.post(base, json=payload)
    path = base + "/" + created.json()["data"]["id"]
    params = {"choiceField": "parameters", "revision": 1}
    page = (await client.get(path, params={**params, "page": 2})).json()["data"]
    assert page["total"] == 35 and len(page["items"]) == 10
    found = (await client.get(path, params={**params, "exactChoice": "parameter_30"})).json()[
        "data"
    ]
    assert [r["value"] for r in found["items"]] == ["parameter_30"]
    rows = [{"id": str(i), "value": {"index": i, "terms": [name]}} for i, name in enumerate(names)]
    rows[0]["value"]["type"] = None
    rows[-1]["value"]["type"] = "null"
    form = await client.post(base, json={"kind": "FORM_ROWS", "rows": rows})
    form_path = base + "/" + form.json()["data"]["id"]
    result = await client.get(form_path, params={"revision": 1, "q": "parameter_30"})
    assert result.json()["data"]["items"] == [rows[30]]
    typed = await client.get(form_path, params={"revision": 1, "rowType": "null"})
    assert typed.status_code == 200, typed.text
    assert typed.json()["data"]["items"] == [rows[-1]]


async def test_private_v1_undeclared_fields_are_projected_before_paging(site):
    """An authorized private query returns only keys not declared by the selected data row; page revisions.

    Illegal sources go through real HTTP and database paths.
    """
    client, _ = site
    base, _, _ = await _context(client)
    declared = [f"col_{i}" for i in range(31)]
    keys = [*declared, *(f"extra_{i}" for i in range(32)), "Odd.字段"]
    kind = "V1_UNDECLARED_FIELDS"
    rows = [{"id": "source", "value": {"declared": declared, "keys": keys}}]
    created = await client.post(base, json={"kind": kind, "rows": rows})
    assert created.status_code == 201, created.text
    identifier = created.json()["data"]["id"]
    path = base + "/" + identifier
    page = (await client.get(path, params={"revision": 1, "page": 2})).json()["data"]
    assert (page["total"], page["size"]) == (33, 25)
    assert [item["value"]["name"] for item in page["items"]] == keys[-8:]
    target = {
        "id": sha256("Odd.字段".encode()).hexdigest(),
        "value": {"name": "Odd.字段"},
    }
    found = await client.get(path, params={"revision": 1, "q": "odd."})
    assert found.json()["data"]["items"] == [target]
    assert (await client.get(path, params={"revision": 1, "q": "col_30"})).json()["data"][
        "total"
    ] == 0
    other = await client.post("/api/v1/workspaces", json={"key": "other-field", "name": "other"})
    foreign = base.replace(base.split("/")[4], other.json()["data"]["id"]) + "/" + identifier
    assert (await client.get(foreign, params={"revision": 1})).status_code == 404
    for malformed in (
        [None],
        [{"id": "source"}],
        [{**rows[0], "extra": True}],
        [{"id": "source", "value": {"declared": [], "keys": ["dup", "dup"]}}],
        [{"id": "source", "value": {"declared": [], "keys": [], "values": {}}}],
    ):
        invalid = await client.post(base, json={"kind": kind, "rows": malformed})
        assert invalid.status_code == 400, invalid.text
    declared.append("Odd.字段")
    assert (await client.put(path, json={"revision": 1, "rows": rows})).status_code == 200
    assert (await client.get(path, params={"revision": 1})).status_code == 409
    assert (await client.get(path, params={"revision": 2, "q": "odd."})).json()["data"][
        "total"
    ] == 0


async def test_large_dataset_snapshot_keeps_backend_pages_search_and_replacement(site):
    """A large dataset is registered as one snapshot; SQL still searches the complete set and locates any page.

    A small revision can fall back to ordinary storage.
    """

    client, db = site
    base, _, _ = await _context(client)
    rows = [
        {
            "id": f"id-{i}",
            "value": {
                "row": {"key": f"row_{i}", "values": {"name": "北京"}},
                "index": i,
            },
        }
        for i in range(4100)
    ]
    rows[4099]["value"]["row"]["key"] = "Special_%_LAST"
    created = await client.post(base, json={"kind": "DATASET_ROWS", "rows": rows})
    assert created.status_code == 201, created.text
    identifier = created.json()["data"]["id"]
    path = f"{base}/{identifier}"
    alias = orm_alias(db.settings)
    context = await TableQueryContextRow.objects.using(alias).aget(business_id=identifier)
    assert context.kind == "DATASET_ROWS_PACKED"
    assert await TableQueryValueRow.objects.using(alias).filter(query_id=identifier).acount() == 1
    last = await client.get(path, params={"revision": 1, "page": 41, "size": 100})
    assert last.status_code == 200, last.text
    assert last.json()["data"]["total"] == 4100
    assert last.json()["data"]["items"][-1] == rows[-1]
    found = await client.get(path, params={"revision": 1, "q": "special_%_last"})
    assert found.status_code == 200, found.text
    assert found.json()["data"]["total"] == 1
    assert found.json()["data"]["items"] == [rows[-1]]
    empty = await client.get(path, params={"revision": 1, "page": 1000})
    assert empty.json()["data"]["items"] == []
    assert empty.json()["data"]["total"] == 4100
    replaced = await client.put(path, json={"revision": 1, "rows": rows[:3]})
    assert replaced.status_code == 200, replaced.text
    assert (await client.get(path, params={"revision": 1})).status_code == 409
    current = await client.get(path, params={"revision": 2})
    assert current.json()["data"]["items"] == rows[:3]
    assert current.json()["data"]["total"] == 3
    assert (await client.delete(path)).status_code == 204
    assert (await client.get(path, params={"revision": 2})).status_code == 404


async def test_saved_dataset_source_copies_authorized_revision_and_keeps_private_replacements(
    site,
):
    """Saved data can form a private snapshot directly.

    Later saves, replacements, over-privileged access, and old revisions cannot change its source boundary.
    """
    client, _ = site
    base, initial, _ = await _context(client)
    await client.delete(base + "/" + initial["id"])
    root = base.removesuffix("/table-queries")
    rows = [{"key": f"item_{i}", "values": {"name": f"Name {i}"}} for i in range(61)]
    content = {
        "kind": "DATASET",
        "document": {
            "schemaVersion": "2.0",
            "shape": "TABLE",
            "fields": {"name": {"type": "string", "required": True, "nullable": False}},
            "source": {"kind": "STATIC", "rows": rows},
        },
    }
    resource = await client.post(
        root + "/resources",
        json={
            "kind": "DATASET",
            "key": "saved_rows",
            "name": "Saved rows",
            "content": content,
        },
    )
    assert resource.status_code == 201, resource.text
    resource_id = resource.json()["data"]["id"]
    draft_path = root + "/resources/" + resource_id + "/draft"
    draft = (await client.get(draft_path)).json()["data"]
    body = {
        "kind": "DATASET_ROWS",
        "draft": {"resourceId": resource_id, "revision": draft["revision"]},
    }
    created = await client.post(base, json=body)
    assert created.status_code == 201, created.text
    context = created.json()["data"]
    path = base + "/" + context["id"]
    page = (await client.get(path, params={"revision": 1, "page": 3, "size": 20})).json()["data"]
    assert page["total"] == 61
    assert [item["id"] for item in page["items"]] == [str(i) for i in range(40, 60)]
    assert page["items"][0]["value"] == {"row": rows[40], "index": 40}
    found = (await client.get(path, params={"revision": 1, "q": "ITEM_60"})).json()["data"]
    assert found["total"] == 1 and found["items"][0]["value"] == {
        "row": rows[60],
        "index": 60,
    }
    assert (await client.get(path, params={"revision": 1, "q": "%"})).json()["data"]["total"] == 0
    outside = (await client.get(path, params={"revision": 1, "page": 99})).json()["data"]
    assert outside["items"] == [] and outside["total"] == 61
    other = (
        await client.post(
            "/api/v1/workspaces", json={"key": "other_source", "name": "Other source"}
        )
    ).json()["data"]["id"]
    assert (
        await client.post(f"/api/v1/workspaces/{other}/table-queries", json=body)
    ).status_code == 404
    assert (await client.post(base, json={**body, "kind": "MESSAGE_TABLE"})).status_code == 400
    assert (await client.post(base, json={**body, "rows": []})).status_code == 400
    content["document"]["source"]["rows"] = [rows[0]]
    changed = await client.put(draft_path, json={"revision": draft["revision"], "content": content})
    assert changed.status_code == 200, changed.text
    assert (await client.post(base, json=body)).status_code == 409
    unchanged = (await client.get(path, params={"revision": 1})).json()["data"]
    assert unchanged["total"] == 61
    replacement = await client.put(
        path,
        json={
            "revision": 1,
            "rows": [{"id": "kept", "value": {"row": rows[0], "index": 0}}],
        },
    )
    assert replacement.status_code == 200, replacement.text
    result = (await client.get(path, params={"revision": 2})).json()["data"]
    assert result["total"] == 1 and result["items"][0]["id"] == "kept"
    final = (await client.get(draft_path)).json()["data"]
    assert final["revision"] == changed.json()["data"]["revision"]
    assert final["documentHash"] == changed.json()["data"]["documentHash"]
    assert (await client.delete(path)).status_code == 204
    assert (await client.get(path, params={"revision": 2})).status_code == 404


async def test_sorted_temporary_rows_keep_source_identity(site):
    """Sort database snapshots and ordinary rows before selecting a page, retaining literal dotted keys."""
    client, _ = site
    base, _, _ = await _context(client)
    for count in (8, 4096):
        rows = [
            {
                "id": str(i),
                "value": {"row": {"key": f"key{i}", "values": {"n.a": i % 4}}, "index": i},
            }
            for i in range(count)
        ]
        created = await client.post(base, json={"kind": "DATASET_ROWS", "rows": rows})
        assert created.status_code == 201, created.text
        context = created.json()["data"]
        url = base + "/" + context["id"]
        params = {"revision": context["revision"], "size": 2, "page": 2}
        for sort in ("type:asc", "value.x[*]:asc", "value.n.a:asc,value.n.a:desc", "position:up"):
            assert (await client.get(url, params={**params, "sort": sort})).status_code == 400
        for q in ("", "key"):
            result = await client.get(
                url, params={**params, "sort": "value.n.a:desc,position:desc", "q": q}
            )
            assert result.status_code == 200, result.text
            data = result.json()["data"]
            assert data["total"] == count
            expected = sorted(range(count), key=lambda i: (i % 4, i), reverse=True)
            assert data["items"] == [rows[i] for i in expected[2:4]]
        original = await client.get(url, params=params)
        assert original.json()["data"]["items"] == rows[2:4]
