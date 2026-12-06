"""Pair editable HTTP datasets with deployment-registered fixed routes.

Credentials and transport receive only configuration after authorization completes.
"""

import re
from ipaddress import ip_address, ip_network
from typing import Literal, Self
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator

PRIVATE = tuple(
    ip_network(v) for v in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")
)
HEADER = re.compile(r"[a-zA-Z][a-zA-Z0-9-]{0,78}")
RESERVED = {
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "expect",
    "te",
    "upgrade",
    "cookie",
    "set-cookie",
    "authorization",
    "forwarded",
    "content-type",
    "accept-encoding",
}


def safe_header(name: str) -> bool:
    """Ordinary and signature request headers share name checks.

    Transport and proxy control headers always remain reserved for the managed client or dedicated
    authentication nodes.
    """
    lower = name.lower()
    return (
        bool(HEADER.fullmatch(name))
        and lower not in RESERVED
        and not lower.startswith(("proxy-", "x-forwarded-", "x-original-", "x-rewrite-"))
    )


def literal_header(name: str) -> bool:
    """User request headers cannot store plaintext values of platform or common authentication.

    Controlled auth headers are produced only after the server binds a versioned credential.
    """
    return safe_header(name) and name.lower() not in {
        "api-key",
        "x-api-key",
        "x-auth-token",
        "x-access-token",
    }


def safe_path(path: str) -> bool:
    """Allow only already-encoded, unambiguous absolute paths.

    Exclude network paths, dot segments, and double decoding to fix the resource boundary at approval
    time.
    """
    return (
        bool(re.fullmatch(r"/[a-zA-Z0-9/_~.\-]*", path))
        and "//" not in path
        and not (set(path.split("/")) & {".", ".."})
    )


class CredentialGrant(BaseModel):
    """Restrict a single immutable credential version to the specified algorithm or auth scheme.

    A signature-only key is prevented from being sent upstream directly as a token.
    """

    model_config = ConfigDict(extra="forbid")
    version_id: str
    purposes: list[Literal["BASIC", "BEARER", "API_KEY", "HMAC_SHA256", "AES256_GCM"]]


class DatasetConnection(BaseModel):
    """The deployment fixes tenant, environment, read path, authorized users, and credential scope per version.

    Ordinary drafts may select only this registered entry.
    """

    model_config = ConfigDict(extra="forbid")
    workspace_id: str
    environment_version_id: str
    origin: str
    address: str
    allow_private: bool = False
    routes: dict[str, list[Literal["GET", "POST"]]]
    service_account_ids: list[str] = Field(default_factory=list)
    user_ids: list[str]
    identity_id: str
    credentials: dict[str, CredentialGrant] = Field(default_factory=dict)
    request_headers: list[str] = Field(default_factory=list)
    signature_header: str = "X-Signature"
    auth_kinds: list[Literal["NONE", "BASIC", "BEARER", "API_KEY", "HMAC_SHA256", "AES256_GCM"]] = (
        Field(default=["NONE"])
    )
    retry_reads: bool = False

    @model_validator(mode="after")
    def verify_target(self) -> Self:
        """Check static addresses and TLS hostnames at service startup.

        Enterprise private networks require separate approval; loopback and link-local addresses are
        always closed.
        """
        url = urlsplit(self.origin)
        if (
            url.scheme != "https"
            or not url.hostname
            or not re.fullmatch(r"[a-z0-9.-]+", url.hostname)
            or self.origin != "https://" + url.hostname + (f":{url.port}" if url.port else "")
        ):
            raise ValueError("Expected an HTTPS DNS origin without credentials, path or query")
        # Fixed numeric addresses remove DNS resolution during data fetching; enterprise private
        # ranges pass only by explicit policy, and link-local and translation prefixes are always
        # excluded.
        address = ip_address(self.address)
        private = any(address in network for network in PRIVATE)
        forbidden_address = (
            address.is_multicast
            or address.is_reserved
            or getattr(address, "ipv4_mapped", None)
            or "%" in self.address
            or self.address == "168.63.129.16"
        )
        if (
            (not address.is_global and not (private and self.allow_private))
            or forbidden_address
            or any(
                address in ip_network(n)
                for n in (
                    "2002::/16",
                    "2001::/32",
                    "64:ff9b::/96",
                    "64:ff9b:1::/48",
                    "fd00:ec2::/32",
                    "fd20:ce::254/128",
                )
            )
        ):
            raise ValueError("Dataset destination address is forbidden")
        if not all(safe_path(path) for path in self.routes) or not all(
            literal_header(h) for h in self.request_headers
        ):
            raise ValueError("Invalid approved dataset route or header")
        if not safe_header(self.signature_header):
            raise ValueError("Invalid managed authentication header")
        return self
