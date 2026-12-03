"""Use an isolated HTTP transport fixture to check signed raw bytes, authorization, and complete pagination.

Private fields in responses must never appear in previews.
"""

import asyncio
import base64
import errno
import hashlib
import hmac
import json
import ssl
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from tempfile import NamedTemporaryFile

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.x509.oid import NameOID
from pydantic import ValidationError

from srv.resources.datasets import request
from srv.resources.datasets.connection import DatasetConnection
from srv.resources.datasets.policy import bind_connection
from srv.resources.datasets.request import (
    MAX_BYTES,
    build_request,
    fetch_rows,
    masked_preview,
    verify_signature,
)
from srv.core.logging_context import inbound_trace, use_trace
from srv.core.problem import Problem
from srv.resources.services.resource import check_document

REF = "00000000-0000-4000-8000-000000000001"
ENV = "00000000-0000-4000-8000-000000000002"
VERSION = "00000000-0000-4000-8000-000000000003"
NOW = datetime(2024, 1, 1, tzinfo=UTC)


def config():
    """Construct a read request that has duplicate keys, empty values, and non-ASCII parameters together.

    With a mapping selecting only one upstream business field.
    """
    return {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {"label": {"type": "string", "required": True, "nullable": False}},
        "source": {
            "kind": "HTTP",
            "connectionRef": REF,
            "environmentVersionId": ENV,
            "method": "GET",
            "path": "/items",
            "query": [{"name": "q", "value": {"parameter": "search"}}, {"name": "q", "value": ""}],
            "headers": {},
            "parameters": {"search": "string"},
            "body": None,
            "auth": {
                "kind": "SIGNED",
                "algorithm": "HMAC_SHA256",
                "header": "X-Signature",
                "secretRef": "catalog",
                "secretVersionId": VERSION,
                "input": {
                    "op": "JOIN",
                    "separator": "|",
                    "parts": [{"op": "PATH"}, {"op": "QUERY"}, {"op": "TIMESTAMP"}, {"op": "BODY"}],
                },
            },
            "mapping": {"rows": "/items", "key": "/id", "values": {"label": "/name"}},
        },
    }


def connection():
    """Register the exact path, identity, environment, and credential version in the deployment.

    The test transport receives requests only in memory and does not contact this address.
    """

    return DatasetConnection(
        workspace_id="workspace",
        environment_version_id=ENV,
        origin="https://upstream.example",
        address="93.184.216.34",
        routes={"/items": ["GET"]},
        user_ids=["actor"],
        credentials={
            "catalog": {
                "version_id": VERSION,
                "purposes": ["HMAC_SHA256", "AES256_GCM", "BASIC", "API_KEY"],
            }
        },
        auth_kinds=["HMAC_SHA256"],
        identity_id="dataset-reader",
    )


def bound(doc):

    return bind_connection({REF: connection()}, "workspace", "actor", ENV, doc)


def test_custom_signature_matches_wire_bytes():
    """Compute the expected digest from independent fixed bytes and compare it with the send target.

    Parameter values keep both occurrences in order and encode Chinese and spaces.
    """
    doc = config()
    check_document("DATASET", {"kind": "DATASET", "document": doc})

    wire = build_request(bound(doc), {"search": "雪 +"}, NOW, lambda *_: "fixture")
    query = b"q=%E9%9B%AA%20%2B&q="
    expected = hmac.new(b"fixture", b"/items|" + query + b"|1704067200|", hashlib.sha256)
    assert wire.url.raw_path == b"/items?" + query
    assert wire.headers["X-Signature"] == expected.hexdigest()
    assert wire.headers["Host"] == "upstream.example"
    assert (
        wire.url.host == "93.184.216.34" and wire.extensions["sni_hostname"] == "upstream.example"
    )


@pytest.mark.parametrize(
    ("op", "query"),
    [("QUERY", b"q=abc&q=&page=1"), ("SORTED_QUERY", b"page=1&q=&q=abc")],
)
async def test_paged_signature_probe_matches_first_wire_request(op, query, caplog):
    """Compare the actually sent first page and offline signature verification against an independent digest.

    The sorted view retains pagination parameters without changing wire parameter order.
    """

    doc = config()
    doc["source"]["auth"]["input"] = {"op": op}
    doc["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "next": "/more",
        "maxPages": 2,
    }
    conf, args = bound(doc), {"search": "abc"}
    expected = hmac.new(b"fixture", query, hashlib.sha256).hexdigest()

    outbound_ids = []
    trace_id, span_id = "a" * 32, "b" * 16
    trace = inbound_trace({"x-trace-id": trace_id, "x-cspanid": span_id}, "dataset-request")

    def upstream(req):
        outbound_ids.append((req.headers.get("x-trace-id"), req.headers.get("x-cspanid")))
        assert req.url.query == b"q=abc&q=&page=1" and req.headers["X-Signature"] == expected
        return httpx.Response(200, stream=httpx.ByteStream(b'{"items":[],"more":false}'))

    def secret(*_):
        return "fixture"

    caplog.set_level(20)
    with use_trace(trace):
        assert await fetch_rows(conf, args, secret, transport=httpx.MockTransport(upstream)) == []
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "") == "_com_http_success"]
    assert len(records) == 1
    fields = records[0].veriq_fields
    assert outbound_ids == [(trace_id, fields["cspanid"])]
    assert fields["traceid"] == trace_id
    assert fields["spanid"] == span_id and fields["cspanid"] != span_id
    probe = {"at": "2024-01-01T00:00:00Z", "expected": expected}
    assert verify_signature(conf, args, secret, probe) == {"signatureMatches": True}


async def test_dataset_request_uses_only_approved_connection():
    """Neither the target nor redirects may bypass the deployment registration through the data source.

    All mapped rows are returned only after pagination completes, and previews do not repeat original content.
    """
    doc = config()
    check_document("DATASET", {"kind": "DATASET", "document": doc})

    for ws, actor, env in [
        ("other", "actor", ENV),
        ("workspace", "other", ENV),
        ("workspace", "actor", REF),
    ]:
        with pytest.raises(Problem):
            bind_connection({REF: connection()}, ws, actor, env, doc)
    doc["source"]["path"] = "//unapproved.example"
    with pytest.raises(Problem):
        bound(doc)
    doc["source"]["path"] = "/items"
    doc["source"]["pagination"] = {
        "kind": "CURSOR",
        "parameter": "after",
        "next": "/next",
        "maxPages": 2,
    }
    calls = []

    def upstream(req):
        calls.append(req.url.params.get("after"))
        return httpx.Response(
            200,
            json={
                "items": [{"id": f"r{len(calls)}", "name": "private"}],
                "next": None if len(calls) == 2 else "next",
                "unmapped": "private",
            },
        )

    def stream(response):
        return httpx.Response(
            response.status_code,
            headers=response.headers,
            stream=httpx.ByteStream(response.content),
        )

    async def read(handler):
        return await fetch_rows(
            bound(doc),
            {"search": "x"},
            lambda *_: "fixture",
            transport=httpx.MockTransport(lambda req: stream(handler(req))),
        )

    result = await read(upstream)
    assert calls == [None, "next"]
    assert result == [{"key": f"r{i}", "values": {"label": "private"}} for i in [1, 2]]
    preview = masked_preview(result)
    assert (
        preview["rowCount"] == 2
        and "private" not in str(preview)
        and "unmapped" not in str(preview)
    )
    for response in [
        httpx.Response(302, headers={"Location": "https://other.example"}),
        httpx.Response(403, text="private"),
        httpx.Response(200, json={"items": [{"id": "only"}], "next": None}),
        httpx.Response(200, json={"items": [], "next": "loop"}),
        httpx.Response(200, json={"items": []}),
    ]:
        with pytest.raises(Problem) as failed:
            await read(lambda _, current=response: current)
        assert "private" not in str(failed.value)
    doc["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "next": "/more",
        "maxPages": 1,
    }
    with pytest.raises(Problem):
        await read(lambda _: httpx.Response(200, json={"items": [], "more": True}))


@pytest.fixture(name="dataset_deployment")
def shared_dataset_deployment():
    """Each real server test gets its own deployment registry.

    Register exact identifiers after the workspace, current user, and credential version are created.
    """
    return {}


async def test_http_preview_copy_publish_and_revocation(dataset_deployment, site, monkeypatch):
    """Go through the resource's formal create, preview, publish, copy, and revoke entry points.

    Verify edit permission and target credential binding, and check that errors contain no original content.
    """
    from test_auth import login, setup
    from test_publish import create, publish
    from test_workspace import workspace

    client, db = site
    await setup(client)
    await login(client)
    ws = await workspace(client, "source")
    target = await workspace(client, "target")
    actor = (await client.get("/api/v1/auth/session")).json()["data"]["user"]["id"]
    cred_path = f"/api/v1/workspaces/{ws}/credentials"
    created = await client.post(
        cred_path,
        json={
            "secretRef": "catalog",
            "value": {"value": "fixture-only"},
            "allowedIdentityIds": ["dataset-reader"],
        },
    )
    assert created.status_code == 201, created.text
    version = created.json()["data"]["versionId"]
    dataset_deployment[REF] = connection().model_copy(
        update={
            "workspace_id": ws,
            "user_ids": [actor],
            "credentials": {
                "catalog": connection()
                .credentials["catalog"]
                .model_copy(update={"version_id": version})
            },
        }
    )
    doc = config()
    doc["source"]["auth"]["secretVersionId"] = version
    path = await create(client, ws, "remote", {"kind": "DATASET", "document": doc})
    data = {"document": doc, "arguments": {"search": "abc"}}
    seen = []
    rows = [{"id": "one", "name": "fixture-only"}]

    def upstream(req):
        seen.append(req.url.raw_path)
        return httpx.Response(200, stream=httpx.ByteStream(json.dumps({"items": rows}).encode()))

    monkeypatch.setattr(
        request, "open_transport", lambda: httpx.MockTransport(upstream), raising=False
    )
    result = await client.post(path + "/http-preview", json=data)
    assert result.status_code == 200, result.text
    assert result.json()["data"] == {"rowCount": 1, "sample": [{"fields": ["label"]}]}
    assert seen == [b"/items?q=abc&q="] and "fixture-only" not in result.text
    rows[:] = [{"id": "row" + str(i), "name": "fixture-only"} for i in range(12)]
    fetched = await client.post(path + "/http-preview", json={**data, "samplePage": {}})
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["data"]["rowCount"] == 12
    receipt = fetched.json()["data"]["context"]
    query = {"id": receipt["id"], "revision": receipt["revision"], "page": 1, "size": 1, "q": "lab"}
    found = await client.post(path + "/http-preview", json={**data, "samplePage": query})
    assert found.status_code == 200, found.text
    assert found.json()["data"]["items"] == [{"id": "0", "value": {"fields": ["label"]}}]
    assert found.json()["data"]["total"] == 10 and "fixture-only" not in found.text
    last = await client.post(
        path + "/http-preview", json={**data, "samplePage": {**query, "page": 10}}
    )
    assert last.json()["data"]["items"] == [{"id": "9", "value": {"fields": ["label"]}}]
    outside = await client.post(
        path + "/http-preview", json={**data, "samplePage": {**query, "page": 11}}
    )
    assert outside.json()["data"]["items"] == []
    changed = await client.post(
        path + "/http-preview", json={**data, "arguments": {"search": "other"}, "samplePage": query}
    )
    assert changed.status_code == 404
    generic = await client.get(
        f"/api/v1/workspaces/{ws}/table-queries/{receipt['id']}", params={"revision": 1}
    )
    assert generic.status_code == 404
    assert len(seen) == 2
    assert (
        await client.delete(f"/api/v1/workspaces/{ws}/table-queries/{receipt['id']}")
    ).status_code == 204
    expected = hmac.new(b"fixture-only", b"/items|q=abc&q=|1704067200|", hashlib.sha256).hexdigest()
    probe = {"at": "2024-01-01T00:00:00Z", "expected": expected}
    for value, matches in [(expected, True), ("0" * 64, False)]:
        result = await client.post(
            path + "/http-preview", json={**data, "verifySignature": {**probe, "expected": value}}
        )
        assert result.status_code == 200, result.text
        assert result.json()["data"] == {"signatureMatches": matches}
    paged = deepcopy(doc)
    paged["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "next": "/more",
        "maxPages": 2,
    }
    expected = hmac.new(
        b"fixture-only", b"/items|q=abc&q=&page=1|1704067200|", hashlib.sha256
    ).hexdigest()
    result = await client.post(
        path + "/http-preview",
        json={
            **data,
            "document": paged,
            "verifySignature": {"at": "2024-01-01t00:00:00z", "expected": expected},
        },
    )
    assert result.status_code == 200, result.text
    assert result.json()["data"] == {"signatureMatches": True}
    assert len(seen) == 2
    published, _, _ = await publish(client, db, path)
    copied = await client.post(
        f"/api/v1/workspaces/{target}/resources/dataset-copies",
        json={
            "sourceWorkspaceId": ws,
            "sourceDatasetVersionId": published["id"],
            "key": "copy",
            "name": "copy",
        },
    )
    assert copied.status_code == 201, copied.text
    other = f"/api/v1/workspaces/{target}/resources/{copied.json()['data']['id']}"
    source = (await client.get(other + "/draft")).json()["data"]["content"]["document"]["source"]
    assert source["connectionRef"] is source["environmentVersionId"] is None
    assert source["auth"]["secretRef"] is source["auth"]["secretVersionId"] is None
    assert (await client.get(other + "/validation-preview")).status_code == 422
    assert (await client.post(other + "/http-preview", json=data)).status_code == 422

    doc["source"]["pagination"] = {"kind": "PAGE", "parameter": "p", "next": "/more", "maxPages": 2}

    async def revoke_during_read(req):
        assert (
            await client.post(f"{cred_path}/catalog/versions/{version}/revoke", json={})
        ).status_code == 200
        seen.append(req.url.raw_path)
        return httpx.Response(200, stream=httpx.ByteStream(b'{"items":[],"more":true}'))

    monkeypatch.setattr(request, "open_transport", lambda: httpx.MockTransport(revoke_during_read))
    assert (await client.post(path + "/http-preview", json=data)).status_code == 422
    assert (await client.post(path + "/http-preview", json=data)).status_code == 422
    assert len(seen) == 3


@pytest.mark.parametrize("binding", ["unbound", "registered"])
async def test_custom_managed_header_never_reaches_readable_draft(
    dataset_deployment, site, binding
):
    """The formal resource endpoint blocks managed authentication headers in different letter cases on both first write.

    Revision; the original draft stays readable and ordinary headers remain editable.
    """
    from test_auth import login, setup
    from test_publish import create
    from test_workspace import workspace

    client, _ = site
    await setup(client)
    await login(client)
    ws = await workspace(client, "tenant")
    actor = (await client.get("/api/v1/auth/session")).json()["data"]["user"]["id"]
    base = f"/api/v1/workspaces/{ws}/resources"
    doc = config()
    source = doc["source"]
    if binding == "registered":
        source["auth"] = {"kind": "NONE"}
        dataset_deployment[REF] = connection().model_copy(
            update={
                "workspace_id": ws,
                "user_ids": [actor],
                "auth_kinds": ["NONE"],
                "request_headers": ["X-Locale"],
                "signature_header": "X-Managed-Proof",
            }
        )
    else:
        source.update(connectionRef=None, environmentVersionId=None)
        source["auth"].update(header="X-Managed-Proof", secretRef=None, secretVersionId=None)
    source["headers"] = {"X-Locale": "en"}
    content = {"kind": "DATASET", "document": doc}
    path = await create(client, ws, "ordinary", content)
    source["headers"]["X-Locale"] = "zh"
    edit = await client.put(path + "/draft", json={"revision": 1, "content": content})
    assert edit.status_code == 200, edit.text
    original = (await client.get(path + "/draft")).json()["data"]
    assert original["revision"] == 2 and original["content"] == content
    source["headers"]["x-MAnaged-Proof"] = "fixture-sensitive-marker"
    create_response = await client.post(
        base, json={"kind": "DATASET", "key": "rejected", "name": "rejected", "content": content}
    )
    edit = await client.put(path + "/draft", json={"revision": 2, "content": content})
    for response in (create_response, edit):
        assert response.status_code == 422 and "DATASET_HEADER_FORBIDDEN" in response.text
        assert "fixture-sensitive-marker" not in response.text
        assert "managed-proof" not in response.text.lower()
    assert (await client.get(path + "/draft")).json()["data"] == original
    listing = (await client.get(base)).json()["data"]["items"]
    assert [resource["key"] for resource in listing] == ["ordinary"]
    if binding == "registered":
        source["headers"] = {"X-Locale": "zh"}
        target = dataset_deployment[REF]
        # A connection without access, another environment, or a nonexistent version must yield the same result,
        # preventing probing of deployment approval records through ordinary request headers.
        for overrides in (
            {"workspace_id": "other"},
            {"environment_version_id": VERSION},
            {"user_ids": []},
            None,
        ):
            if overrides is None:
                dataset_deployment.pop(REF)
            else:
                dataset_deployment[REF] = target.model_copy(update=overrides)
            denied = await client.put(path + "/draft", json={"revision": 2, "content": content})
            assert denied.status_code == 422
            assert denied.json()["code"] == "DATASET_CONNECTION_UNAVAILABLE"
        assert (await client.get(path + "/draft")).json()["data"] == original


def test_post_signs_actual_typed_body_and_requires_declared_arguments():
    """The body is canonically encoded by real JSON type, and the signature and request share the same bytes.

    A stringified object or extra argument cannot masquerade as the declared type.
    """

    doc = config()
    source = doc["source"]
    source.update(
        method="POST",
        parameters={"payload": "object", "search": "string"},
        body={"parameter": "payload"},
    )
    source["auth"]["input"] = {"op": "BODY"}
    check_document("DATASET", {"kind": "DATASET", "document": doc})
    approved = connection().model_copy(update={"routes": {"/items": ["POST"]}})
    auth = bind_connection({REF: approved}, "workspace", "actor", ENV, doc)
    args = {"payload": {"z": True, "a": "雪"}, "search": ""}
    wire = build_request(auth, args, NOW, lambda *_: "fixture")
    actual = '{"a":"雪","z":true}'.encode()
    assert wire.content == actual
    assert wire.headers["X-Signature"] == hmac.new(b"fixture", actual, hashlib.sha256).hexdigest()
    for invalid in [{**args, "extra": ""}, {**args, "payload": "{}"}, {"search": ""}]:
        with pytest.raises(Problem):
            build_request(auth, invalid, NOW, lambda *_: "fixture")


@pytest.mark.parametrize(
    ("body", "media", "expected"),
    [
        (
            {"form": [{"name": "q", "value": {"parameter": "search"}}, {"name": "q", "value": ""}]},
            "application/x-www-form-urlencoded",
            b"q=%E9%9B%AA+%2B&q=",
        ),
        ({"raw": {"parameter": "search"}}, "text/plain; charset=utf-8", "雪 +".encode()),
    ],
)
def test_form_and_raw_sign_exact_content(body, media, expected):
    """The signature matches the actual form or plain-text body byte for byte.

    The header interpolation and signature timestamp in the same request come from the same input.
    """

    doc = config()
    source = doc["source"]
    source.update(
        method="POST",
        parameters={"search": "string"},
        body=body,
        headers={"X-Time": "t={{request.timestamp}}"},
    )
    source["auth"]["input"] = {"op": "BODY"}
    check_document("DATASET", {"kind": "DATASET", "document": doc})
    target = connection().model_copy(
        update={"routes": {"/items": ["POST"]}, "request_headers": ["X-Time"]}
    )
    bound_doc = bind_connection({REF: target}, "workspace", "actor", ENV, doc)
    wire = build_request(bound_doc, {"search": "雪 +"}, NOW, lambda *_: "fixture")
    assert wire.content == expected and wire.headers["content-type"] == media
    assert wire.headers["x-time"] == "t=1704067200"
    assert wire.headers["x-signature"] == hmac.new(b"fixture", expected, hashlib.sha256).hexdigest()


@pytest.mark.parametrize(
    ("kind", "secret", "header", "expected"),
    [
        (
            "BASIC",
            {"username": "reader", "password": "example"},
            "Authorization",
            "Basic cmVhZGVyOmV4YW1wbGU=",
        ),
        ("API_KEY", "fixture", "X-Api-Key", "fixture"),
    ],
)
def test_request_authentication_is_bound_to_approved_method(kind, secret, header, expected):
    """Different authentication methods are checked against the same credential domain.

    Without deployment approval, a version used for signing cannot be sent as a plaintext API key.
    """

    doc = config()
    doc["source"]["auth"] = {
        "kind": kind,
        "secretRef": "catalog",
        "secretVersionId": VERSION,
        **({"header": header} if kind == "API_KEY" else {}),
    }
    check_document("DATASET", {"kind": "DATASET", "document": doc})
    with pytest.raises(Problem):
        bound(doc)
    target = connection().model_copy(
        update={
            "auth_kinds": [kind],
            "signature_header": header if kind == "API_KEY" else "X-Signature",
        }
    )
    conf = bind_connection({REF: target}, "workspace", "actor", ENV, doc)
    assert build_request(conf, {"search": "x"}, NOW, lambda *_: secret).headers[header] == expected


@pytest.mark.parametrize(
    ("case", "code"),
    [
        ("limit", "DATASET_RESPONSE_LIMIT"),
        ("timeout", "DATASET_REQUEST_TIMEOUT"),
        ("status", "DATASET_UPSTREAM_REJECTED"),
        ("incomplete", "DATASET_PAGINATION_INCOMPLETE"),
        ("connect", "DATASET_TRANSPORT_FAILED"),
    ],
)
async def test_http_failure_codes_never_return_partial_values(case, code):
    """Over-limit, upstream rejection, disconnect, timeout.

    A missing terminal marker each get their own classification, so callers do not treat partial results as empty data
    or a failed assertion.
    """

    doc = config()
    doc["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "maxPages": 2,
        "next": "/more",
    }

    def upstream(_request):
        if case == "timeout":
            raise httpx.ReadTimeout("private")
        if case == "connect":
            raise httpx.ConnectError("private")
        if case == "status":
            return httpx.Response(401, stream=httpx.ByteStream(b"private"))
        data = b"x" * (MAX_BYTES + 1) if case == "limit" else b'{"items":[]}'
        return httpx.Response(200, stream=httpx.ByteStream(data))

    with pytest.raises(Problem) as failure:
        await fetch_rows(
            bound(doc),
            {"search": ""},
            lambda *_: "fixture",
            transport=httpx.MockTransport(upstream),
        )
    assert failure.value.code == code and "private" not in str(failure.value)


@pytest.mark.parametrize(
    "addr",
    [
        "127.0.0.1",
        "169.254.169.254",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "100.100.100.200",
        "168.63.129.16",
        "64:ff9b::a9fe:a9fe",
        "fe80::1",
    ],
)
def test_special_destinations_are_never_enabled_by_private_approval(addr):
    """Even if operations approve an enterprise private-network egress, metadata addresses, loopback, link-local.

    Multicast, and transition prefixes cannot be used for an HTTP dataset.
    """

    data = connection().model_dump()
    with pytest.raises(ValidationError):
        DatasetConnection.model_validate({**data, "allow_private": True, "address": addr})
    with pytest.raises(ValidationError):
        DatasetConnection.model_validate({**data, "address": "10.0.0.20"})
    assert (
        DatasetConnection.model_validate(
            {**data, "allow_private": True, "address": "10.0.0.20"}
        ).address
        == "10.0.0.20"
    )


async def test_explicit_pages_form_a_complete_tree_and_retries_only_approved_get():
    """Pagination order is expressed explicitly by parameters; cross-page parent nodes may arrive late.

    Duplicate keys or relations exceeding the depth limit must not return partial success.
    """

    doc = config()
    doc["shape"] = "TREE"
    doc["source"]["mapping"].update(parentKey="/parent", order="/order")
    doc["source"]["pagination"] = {
        "kind": "PAGE",
        "parameter": "page",
        "next": "/more",
        "maxPages": 2,
    }
    target = connection().model_copy(update={"retry_reads": True})
    conf = bind_connection({REF: target}, "workspace", "actor", ENV, doc)
    calls = []

    def upstream(req):
        calls.append(req.url.params["page"])
        if len(calls) == 1:
            raise httpx.ConnectError("temporary") from ConnectionResetError(
                errno.ECONNRESET, "reset"
            )
        first = calls[-1] == "1"
        body = {
            "items": [
                {
                    "id": "leaf" if first else "root",
                    "parent": "root" if first else None,
                    "order": 0,
                    "name": "ok",
                }
            ],
            "more": first,
        }
        return httpx.Response(200, stream=httpx.ByteStream(json.dumps(body).encode()))

    rows = await fetch_rows(
        conf, {"search": ""}, lambda *_: "fixture", transport=httpx.MockTransport(upstream)
    )
    assert calls == ["1", "1", "2"] and [r["key"] for r in rows] == ["leaf", "root"]
    doc["source"]["mapping"]["parentKey"] = "/id"
    with pytest.raises(Problem):
        await fetch_rows(
            bound(doc),
            {"search": ""},
            lambda *_: "fixture",
            transport=httpx.MockTransport(upstream),
        )


def test_untrusted_headers_and_metadata_cannot_enter_drafts_or_private_routes():
    """System and authorization request headers cannot be persisted as plaintext drafts.

    Even with enterprise private networking approved, common cloud IPv6 metadata routes must be rejected.
    """

    doc = config()
    for name in ["Authorization", "COOKIE", "x-api-key", "Proxy-Authorization", "Host"]:
        doc["source"]["headers"] = {name: "fixture"}
        with pytest.raises(Problem):
            check_document("DATASET", {"kind": "DATASET", "document": doc})
    for address in ["fd00:ec2::254", "fd20:ce::254"]:
        with pytest.raises(ValidationError):
            DatasetConnection.model_validate(
                {**connection().model_dump(), "address": address, "allow_private": True}
            )


def test_sorted_signature_and_encryption_verify_outside_builder():
    """Independently decrypt to check the authenticated ciphertext's random nonce and verifiable sort result.

    Parameter filtering applies only to signing and does not change the request's send order.
    """

    doc = config()
    doc["source"]["auth"].update(
        algorithm="AES256_GCM",
        input={"op": "SHA256", "input": {"op": "SORTED_QUERY", "names": ["q"]}},
    )
    conf = bind_connection(
        {REF: connection().model_copy(update={"auth_kinds": ["AES256_GCM"]})},
        "workspace",
        "actor",
        ENV,
        doc,
    )
    key = bytes(range(32))
    wires = [
        build_request(conf, {"search": "雪"}, NOW, lambda *_: base64.b64encode(key).decode())
        for _ in range(2)
    ]
    assert wires[0].headers["X-Signature"] != wires[1].headers["X-Signature"]
    for wire in wires:
        data = base64.b64decode(wire.headers["X-Signature"])
        assert (
            AESGCM(key).decrypt(data[:12], data[12:], None)
            == hashlib.sha256(b"q=&q=%E9%9B%AA").hexdigest().encode()
        )
        assert wire.url.raw_path == b"/items?q=%E9%9B%AA&q="


def test_credential_modes_cannot_be_substituted_on_the_same_origin():
    """The same approved target may have two keys with different purposes.

    Even if a signing credential belongs to the same connection, it cannot be repurposed as a token sent
    directly.
    """

    metadata = {
        **connection().model_dump(),
        "auth_kinds": ["HMAC_SHA256", "BEARER"],
        "credentials": {"catalog": {"version_id": VERSION, "purposes": ["HMAC_SHA256"]}},
    }
    policy = DatasetConnection.model_validate(metadata)
    doc = config()
    bind_connection({REF: policy}, "workspace", "actor", ENV, doc)
    doc["source"]["auth"] = {"kind": "BEARER", "secretRef": "catalog", "secretVersionId": VERSION}
    with pytest.raises(Problem):
        bind_connection({REF: policy}, "workspace", "actor", ENV, doc)


async def test_repeated_mapping_pointers_respect_total_mapped_byte_budget():
    """Multiple business fields may select the same response location.

    The projected total body must also be bounded, preventing a few network bytes from amplifying into oversized
    execution parameters.
    """

    doc = config()
    doc["fields"] = {f"f{i}": doc["fields"]["label"] for i in range(32)}
    doc["source"]["mapping"]["values"] = {name: "/value" for name in doc["fields"]}
    payload = json.dumps({"items": [{"id": "one", "value": "x" * 90000}]}).encode()
    transport = httpx.MockTransport(lambda _: httpx.Response(200, stream=httpx.ByteStream(payload)))
    with pytest.raises(Problem) as failed:
        await fetch_rows(bound(doc), {"search": "x"}, lambda *_: "fixture", transport=transport)
    assert failed.value.code == "DATASET_RESPONSE_LIMIT"


async def test_tls_fixture_receives_signed_wire_target_and_checks_real_server_name(tmp_path):
    """Capture the actual request line, headers, and signature through loopback TLS.

    Delete the temporary self-signed certificate and private key immediately after the SSL context reads them.
    """

    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "upstream.example")])
    today = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(today - timedelta(days=1))
        .not_valid_after(today + timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.DNSName("upstream.example")]), critical=False
        )
        .sign(key, hashes.SHA256())
        .public_bytes(serialization.Encoding.PEM)
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with NamedTemporaryFile(dir=tmp_path, delete_on_close=False) as certificate:
        certificate.write(
            cert
            + key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
        certificate.flush()
        tls.load_cert_chain(certificate.name)
    verified = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    verified.load_verify_locations(cadata=cert.decode())
    names = []
    tls.set_servername_callback(lambda _sock, name, _context: names.append(name))
    received = []

    async def upstream(reader, writer):
        received.append(await reader.readuntil(b"\r\n\r\n"))
        writer.write(
            b'HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{"items":[]}'
        )
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    async with await asyncio.start_server(upstream, "127.0.0.1", 0, ssl=tls) as server:
        port = server.sockets[0].getsockname()[1]
        doc = config()
        doc["source"]["headers"] = {"X-Time": "{{request.timestamp}}"}
        for name in ("upstream.example", "other.example"):
            # The test replaces only the verified numeric destination address in the operations configuration, so it can
            # actually verify the domain, SNI, and raw request bytes on an isolated machine.
            target = connection().model_copy(
                update={
                    "origin": f"https://{name}:{port}",
                    "address": "127.0.0.1",
                    "request_headers": ["X-Time"],
                }
            )
            conf = bind_connection({REF: target}, "workspace", "actor", ENV, doc)
            read = fetch_rows(
                conf,
                {"search": "雪 +"},
                lambda *_: "fixture",
                transport=httpx.AsyncHTTPTransport(verify=verified),
            )
            if name == "upstream.example":
                assert await read == []
            else:
                with pytest.raises(Problem) as error:
                    await read
                assert error.value.code == "DATASET_TRANSPORT_FAILED"
    assert names == ["upstream.example", "other.example"]
    assert len(received) == 1
    start, *lines = received[0].strip().split(b"\r\n")
    headers = dict(line.split(b": ", 1) for line in lines)
    assert headers[b"Host"] == f"upstream.example:{port}".encode()
    assert start == b"GET /items?q=%E9%9B%AA%20%2B&q= HTTP/1.1"
    path, query = start.split(b" ")[1].split(b"?")
    signature = hmac.new(
        b"fixture", b"|".join([path, query, headers[b"X-Time"], b""]), hashlib.sha256
    ).hexdigest()
    assert headers[b"X-Signature"].decode() == signature


async def test_certificate_rejection_is_final_even_for_retryable_get():
    """A TLS certificate error must not be retried just because the connection allows retries.

    The proxy must report a redacted connection failure directly and stop fetching later pages.
    """

    calls = []

    def reject(req):
        calls.append(req.url.raw_path)
        raise httpx.ConnectError("tls") from ssl.SSLCertVerificationError("invalid certificate")

    target = connection().model_copy(update={"retry_reads": True})
    conf = bind_connection({REF: target}, "workspace", "actor", ENV, config())
    with pytest.raises(Problem):
        await fetch_rows(
            conf, {"search": ""}, lambda *_: "fixture", transport=httpx.MockTransport(reject)
        )
    assert len(calls) == 1
