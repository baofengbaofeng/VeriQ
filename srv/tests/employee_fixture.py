"""Use real employee HTTP sessions to create installations, workspaces, and members.

Cross-domain tests share the same authorization and anti-forgery flow.
"""

from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlsplit

import httpx


async def setup(c):
    """Create the first administrator with the installation secret preloaded by the test environment.

    Return the full response so concurrent setup tests can check conflict status.
    """
    return await c.post(
        "/api/v1/setup",
        json={
            "installationSecret": "operator-secret",
            "email": "admin@example.com",
            "displayName": "Administrator",
            "password": "Long password 123!",
        },
    )


async def login(c, email="admin@example.com", password="Long password 123!"):
    """Establish a session for the specified user through the login endpoint.

    On success, synchronize the new token so later mutating requests carry the session's
    anti-forgery credential.
    """
    r = await c.post("/api/v1/auth/login", json={"email": email, "password": password})
    if r.status_code == 200:
        c.headers["X-CSRF-Token"] = r.json()["data"]["csrfToken"]
    return r


@asynccontextmanager
async def client(c, email, password="Long password 123!"):
    """Open an independent browser session for the specified member.

    Obtain the anti-forgery token from the setup endpoint, then log in for cross-role permission checks.
    """
    async with httpx.AsyncClient(
        base_url=str(c.base_url),
        headers={"Origin": str(c.base_url).rstrip("/")},
        trust_env=False,
        timeout=c.timeout,
    ) as other:
        other.headers["X-CSRF-Token"] = (await other.get("/api/v1/setup")).json()["data"][
            "csrfToken"
        ]
        assert (await login(other, email, password)).status_code == 200
        yield other


async def workspace(c, key="alpha"):
    """Create a test space with the given business key through the workspace endpoint.

    On success, return the server-assigned identifier for constructing member and resource requests.
    """
    r = await c.post("/api/v1/workspaces", json={"key": key, "name": key.title()})
    assert r.status_code == 201, r.text
    return r.json()["data"]["id"]


async def invite(c, ws, email="member@example.com", role="VIEWER"):
    """Send an invitation with the given role through the workspace endpoint.

    Extract the one-time credential needed to accept it from the returned link's fragment.
    """
    r = await c.post(f"/api/v1/workspaces/{ws}/invitations", json={"email": email, "role": role})
    assert r.status_code == 201, r.text
    return parse_qs(urlsplit(r.json()["data"]["invitationUrl"]).fragment)["token"][0]


async def accept(c, token, **data):
    """Submit the invitation token and optional new-user profile to the public accept endpoint.

    Keep the full response for replay, expiry, and identity verification.
    """
    return await c.post("/api/v1/auth/invitations/accept", json={"token": token, **data})


async def new_member(c, ws, email="member@example.com", role="VIEWER"):
    """Create a login-capable workspace member by sending and accepting an invitation.

    Return the member account identifier for later role changes or deactivation.
    """
    token = await invite(c, ws, email, role)
    r = await accept(c, token, password="Long password 123!", displayName=email)
    assert r.status_code == 200, r.text
    return r.json()["data"]["id"]
