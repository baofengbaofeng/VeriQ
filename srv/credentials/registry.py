"""Freeze the mapping from execution roles to usable auth adapters and credential versions.

Browser single sign-on must also verify the target environment's origin to avoid handing identity to another site.
"""

from typing import Any
from urllib.parse import urlsplit
from srv.core.problem import Problem




def uses_browser_sso(role: dict[str, Any], adapters: list[dict[str, Any]]) -> bool:
    """Determine the authentication mode from the adapter version fixed to the role.

    Other unselected roles in the same environment do not participate in current evidence or browser capability
    decisions.
    """
    return any(
        item["versionId"] == role["authAdapterVersionId"]
        and item["configuration"]["kind"] == "BROWSER_SSO"
        for item in adapters
    )


def _base_origin(url: str) -> str | None:
    """Reduce business page and identity verification endpoint base URLs to origins, preserving non-default ports.

    Rejecting invalid or incomplete addresses containing user info.
    """
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    hostname = parts.hostname
    if parts.scheme not in {"http", "https"} or not hostname or parts.username is not None:
        return None
    host = f"[{hostname}]" if ":" in hostname else hostname
    default_port = 443 if parts.scheme == "https" else 80
    suffix = f":{port}" if port is not None and port != default_port else ""
    return f"{parts.scheme}://{host}{suffix}"


def validate_browser_sso_scope(environment: dict[str, Any], adapters: list[dict[str, Any]]) -> None:
    """Re-check browser identity sites at both environment freezing and dispatch.

    Distinguishing login endpoints that can obtain account passwords from business origins that only receive redirects
    or sessions.
    """
    fixture = environment.get("fixtureIdentity")
    if fixture and uses_browser_sso(fixture, adapters):
        raise Problem(422, "SSO_FIXTURE_UNSUPPORTED", "Fixture identity requires an HTTP adapter")
    identity_origins = {
        item["configuration"]["idpOrigin"]
        for item in adapters
        if item["configuration"]["kind"] == "BROWSER_SSO"
    }
    if not identity_origins:
        return
    business_origins = {
        _base_origin(environment["baseURL"]),
        _base_origin(environment["apiBaseURL"]),
    }
    allowed = set(environment["allowedOrigins"])
    if business_origins & identity_origins or not (business_origins | identity_origins) <= allowed:
        raise Problem(
            422,
            "SSO_ORIGIN_NOT_ALLOWED",
            "Browser SSO requires separate allowed application and identity origins",
        )
