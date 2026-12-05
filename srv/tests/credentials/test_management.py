"""Create, rotate, and revoke credential versions through workspace endpoints.

Check editor permissions, adapter-reference ownership, and identity-filter results.
"""

from uuid import uuid4

from srv.credentials.models import CredentialVersionRow
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.resources.resource_references_orm import freeze_native_identities
from test_auth import setup, login
from test_workspace import workspace, new_member, client


async def test_credential_write_rejects_invalid_standard_values(site):
    """Invalid credentials leave the version list unchanged and custom login JSON remains usable."""
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    base = f"/api/v1/workspaces/{ws}/credentials"
    payload = {"secretRef": "check", "allowedIdentityIds": ["reader"]}
    invalid_values = (
        {},
        {"token": None},
        {"token": ""},
        {"token": " \u3000\ufeff "},
        {"username": "reader"},
        {"password": "password"},
        {"username": " \t ", "password": "password"},
        {"username": "reader", "password": ""},
    )
    for value in invalid_values:
        response = await c.post(base, json={**payload, "value": value})
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "INVALID_REQUEST"
    assert not (await c.get(base)).json()["data"]["items"]
    invalid = await c.post(
        base, json={**payload, "value": {"token": "synthetic"}, "allowedIdentityIds": [" \t "]}
    )
    assert invalid.status_code == 400
    created = await c.post(
        base, json={**payload, "value": {"username": "reader", "pin": "synthetic"}}
    )
    assert created.status_code == 201, created.text
    versions = base + "/check/versions"
    for value in invalid_values:
        response = await c.post(versions, json={"value": value, "allowedIdentityIds": ["reader"]})
        assert response.status_code == 400, response.text
    assert len((await c.get(base)).json()["data"]["items"]) == 1
    positive = await c.post(
        versions,
        json={
            "value": {"username": "reader", "password": "synthetic password"},
            "allowedIdentityIds": ["reader"],
        },
    )
    assert positive.status_code == 201, positive.text


async def test_version_management_encrypts_never_echoes_and_revokes(site):
    """Compare the synthetic token in creation and listing responses and in database ciphertext.

    Rotation must produce a different version, and revoking the old version again must still succeed.
    """
    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)

    base = f"/api/v1/workspaces/{ws}/credentials"
    value = {"token": "synthetic-super-secret-token"}
    denied = await c.post(
        base,
        json={"secretRef": "business", "value": value, "allowedIdentityIds": ["editor"]},
        headers={"X-VeriQ-Agent-Form": str(uuid4())},
    )
    assert denied.status_code == 404 and denied.json()["code"] == "AGENT_FORM_NOT_FOUND"
    first = await c.post(
        base, json={"secretRef": "business", "value": value, "allowedIdentityIds": ["editor"]}
    )
    assert first.status_code == 201, first.text
    version = first.json()["data"]["versionId"]
    assert value["token"] not in first.text
    listed = await c.get(base)
    assert listed.status_code == 200
    assert value["token"] not in listed.text
    row = await CredentialVersionRow.objects.using(orm_alias(db.settings)).aget(business_id=version)
    assert value["token"].encode() not in row.ciphertext
    assert len(row.nonce) == 12
    assert row.key_id == "primary"
    rotated = await c.post(
        base + "/business/versions",
        json={"value": {"token": "synthetic-rotated"}, "allowedIdentityIds": ["editor"]},
    )
    assert rotated.status_code == 201, rotated.text
    assert rotated.json()["data"]["versionId"] != version
    revoked = await c.post(base + f"/business/versions/{version}/revoke", json={})
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["data"]["revoked"] is True
    again = await c.post(base + f"/business/versions/{version}/revoke", json={})
    assert again.status_code == 200


async def test_credentials_require_current_environment_manager_and_workspace(site):
    """Use an editor session to try listing and creating credentials in its own and an external workspace.

    Verify that a self-reported managed identity cannot replace execution-attempt proof.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other = await workspace(c, "other")
    await new_member(c, ws, role="EDITOR")
    async with client(c, "member@example.com") as editor:
        for target in [ws, other]:
            base = f"/api/v1/workspaces/{target}/credentials"
            assert (await editor.get(base)).status_code == 403
            assert (
                await editor.post(
                    base,
                    json={
                        "secretRef": "forbidden",
                        "value": {"token": "synthetic"},
                        "allowedIdentityIds": ["editor"],
                    },
                )
            ).status_code == 403
    # When the request body self-reports a managed identity and workspace membership but still lacks
    # execution-attempt proof, internal credential resolution must return 403 with the matching error code.
    response = await c.post(
        "/api/v1/runtime/attempts/11111111-1111-4111-8111-111111111111/credentials/resolve",
        json={"trustStatus": "MANAGED", "workspaceId": ws},
    )
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "ATTEMPT_PROOF_REQUIRED"


async def test_adapter_registry_rejects_code_and_cross_workspace_references(site):
    """After registering a declarative adapter, bind a credential version in this workspace.

    Script configuration, cross-workspace references, unauthorized identities, and revoked versions
    must all be rejected.
    """
    from srv.core.problem import Problem
    import pytest

    c, db = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    other = await workspace(c, "other")
    base = f"/api/v1/workspaces/{ws}"
    secret = (
        await c.post(
            base + "/credentials",
            json={
                "secretRef": "business",
                "value": {"token": "synthetic"},
                "allowedIdentityIds": ["editor"],
            },
        )
    ).json()["data"]
    response = await c.post(
        base + "/auth-adapters",
        json={
            "configuration": {
                "kind": "HTTP_BEARER",
                "identityPath": "/me",
                "identityPointer": "/id",
            }
        },
    )
    assert response.status_code == 201, response.text
    adapter = response.json()["data"]
    assert len(adapter["contentHash"]) == 64
    found = (
        await c.get(base + "/auth-adapters", params={"kind": "HTTP_BEARER", "q": "/me"})
    ).json()["data"]
    assert found["items"] == [adapter]
    assert (
        await c.post(
            base + "/auth-adapters", json={"configuration": {"kind": "SCRIPT", "source": "evil()"}}
        )
    ).status_code == 400
    role = {
        "roleKey": "editor",
        "authAdapterVersionId": adapter["versionId"],
        "secretRef": "business",
        "secretVersionId": secret["versionId"],
        "allowedIdentityIds": ["editor"],
    }
    alias = orm_alias(db.settings)
    read = await run_orm_transaction(alias, lambda: freeze_native_identities(alias, ws, [role]))
    assert [item["versionId"] for item in read] == [adapter["versionId"]]
    with pytest.raises(Problem, match="unavailable"):
        await run_orm_transaction(alias, lambda: freeze_native_identities(alias, other, [role]))
    with pytest.raises(Problem, match="allowed identities"):
        await run_orm_transaction(
            alias,
            lambda: freeze_native_identities(
                alias, ws, [{**role, "allowedIdentityIds": ["admin"]}]
            ),
        )
    assert (
        await c.post(base + f"/credentials/business/versions/{secret['versionId']}/revoke", json={})
    ).status_code == 200
    with pytest.raises(Problem, match="revoked"):
        await run_orm_transaction(alias, lambda: freeze_native_identities(alias, ws, [role]))
    href = f"/auth-adapters/{adapter['versionId']}/revoke"
    crossed = await c.post(f"/api/v1/workspaces/{other}" + href, json={})
    assert crossed.status_code == 404 and crossed.json()["code"] == "AUTH_ADAPTER_NOT_FOUND"
    disabled = await c.post(base + href, json={})
    assert disabled.json()["data"] == {**adapter, "revoked": True}


async def test_management_actions_reject_unsupported_methods_before_dispatch(site):
    """Send GET requests to the three write entry points for adding a credential version, revoking a credential.

    Revoking an adapter; all must return the method-not-supported status code.
    """
    c, _ = site
    await setup(c)
    await login(c)
    ws = await workspace(c)
    for suffix in [
        "/credentials/business/versions",
        "/credentials/business/versions/11111111-1111-4111-8111-111111111111/revoke",
        "/auth-adapters/11111111-1111-4111-8111-111111111111/revoke",
    ]:
        response = await c.get(f"/api/v1/workspaces/{ws}" + suffix)
        assert response.status_code == 405


async def test_identity_filter_matches_long_stored_value(site):
    """Use write endpoints to establish an identity longer than one hundred sixty characters.

    Allowed by the contract; the credential list must match it exactly and preserve the existing identity.
    """
    client, _ = site
    await setup(client)
    await login(client)
    ws = await workspace(client)
    path = f"/api/v1/workspaces/{ws}/credentials"
    identity = "identity-" + "a" * 180
    created = await client.post(
        path,
        json={
            "secretRef": "long-identity",
            "value": {"token": "fixture"},
            "allowedIdentityIds": [identity],
        },
    )
    assert created.status_code == 201, created.text
    response = await client.get(path, params={"identityId": identity})
    assert response.status_code == 200, response.text
    page = response.json()["data"]
    assert (
        page["total"] == 1 and page["items"][0]["versionId"] == created.json()["data"]["versionId"]
    )
