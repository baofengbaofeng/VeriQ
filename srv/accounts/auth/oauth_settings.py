"""The employee OAuth adapter only accepts explicitly configured identity endpoints and mappings.

It never auto-registers users or trusts a key URL specified by a token.
"""

from urllib.parse import urlsplit
from uuid import UUID
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from srv.core.contracts import validate_schema


class EmployeeOAuthSettings(BaseModel):
    """Define the fixed resource audience, native client, and external validation endpoints.

    Secrets are only used by resource-server introspection and never enter public configuration.
    """

    model_config = ConfigDict(extra="forbid")
    issuer: str
    audience: str = Field(min_length=1, max_length=256)
    client_id: str = Field(min_length=1, max_length=256)
    jwks_url: str
    introspection_url: str
    introspection_client_id: str = Field(min_length=1, max_length=256)
    introspection_client_secret: SecretStr = Field(min_length=1)
    scope: Literal["veriq:employee"] = "veriq:employee"
    grant_claim: str = Field(default="grant_id", pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    auth_time_claim: str = Field(default="auth_time", pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
    subjects: dict[str, str] = Field(min_length=1, max_length=10000)

    @field_validator("issuer", "jwks_url", "introspection_url")
    @classmethod
    def endpoint(cls, value: str) -> str:
        """Production identity endpoints must be complete HTTPS addresses.

        Development loopback is further restricted by the outer Settings, which always reject
        credentials and redirect parameters.
        """
        url = urlsplit(value)
        local = url.hostname in {"127.0.0.1", "localhost", "::1"}
        invalid_authority = not url.hostname or url.username or url.password
        invalid_components = (
            url.query or url.fragment or "\\" in value or any(c.isspace() for c in value)
        )
        allowed_scheme = url.scheme == "https" or (url.scheme == "http" and local)
        if invalid_authority or invalid_components or not allowed_scheme:
            raise ValueError("OAuth endpoint must use HTTPS or development loopback")
        return value.rstrip("/")

    @field_validator("subjects")
    @classmethod
    def employees(cls, value: dict[str, str]) -> dict[str, str]:
        """Employee identities can only bind to existing platform UUIDs.

        Unknown subjects or empty identifiers cannot infer ownership from email or auto-create an
        account on first login.
        """
        if any(not subject or len(subject) > 256 for subject in value):
            raise ValueError("OAuth subject is invalid")
        return {subject: str(UUID(user)) for subject, user in value.items()}

    def public(self) -> dict[str, str]:
        """Desktop only receives the public fields needed for system-browser authorization.

        The static employee mapping and introspection password always stay in the control service.
        """
        return {
            "issuer": self.issuer,
            "clientId": self.client_id,
            "audience": self.audience,
            "scope": f"openid offline_access {self.scope}",
        }


class McpSettings(BaseModel):
    """Configure a separate resource audience and employee client scope for MCP.

    This keeps desktop tokens from gaining entry permissions through a shared employee mapping.
    """

    model_config = ConfigDict(extra="forbid")
    resource_url: str
    oauth: EmployeeOAuthSettings
    allowed_client_ids: tuple[str, ...] = Field(default=(), max_length=20)
    host: Literal["127.0.0.1", "::1", "0.0.0.0"] = "127.0.0.1"
    port: int = Field(default=8890, ge=1, le=65535)
    tool_manifest_dir: str | None = None
    variable_keys: dict[str, tuple[str, ...]] = Field(default_factory=dict)
    draft_debug_environments: dict[str, tuple[str, ...]] = Field(default_factory=dict)

    @field_validator("variable_keys")
    @classmethod
    def workspace_variables(cls, value: dict[str, tuple[str, ...]]) -> dict[str, tuple[str, ...]]:
        """First limit the format and count of variable keys publishable per workspace.

        Workspace UUIDs are then normalized to the canonical spelling used by server indexes.
        """
        if any(
            len(keys) > 128 or any(validate_schema("Key", key) for key in keys)
            for keys in value.values()
        ):
            raise ValueError("MCP workspace variable keys are invalid")
        return {str(UUID(workspace)): keys for workspace, keys in value.items()}

    @field_validator("draft_debug_environments")
    @classmethod
    def workspace_debug_environments(
        cls, value: dict[str, tuple[str, ...]]
    ) -> dict[str, tuple[str, ...]]:
        """Normalize workspaces and published environment versions to UUID format.

        Runtime only grants draft debugging eligibility based on the exact versions in the
        deployment configuration.
        """
        return {
            str(UUID(workspace)): tuple(str(UUID(environment)) for environment in environments)
            for workspace, environments in value.items()
        }

    @model_validator(mode="after")
    def validate_profile(self) -> "McpSettings":
        """The resource URL must point exactly at the public /mcp path and match the token audience.

        Development environments keep the loopback HTTP exception.
        """
        resource = EmployeeOAuthSettings.endpoint(self.resource_url)
        url = urlsplit(resource)
        if (
            resource != self.resource_url
            or url.path != "/mcp"
            or self.oauth.audience != resource
            or any(not client or len(client) > 256 for client in self.allowed_client_ids)
        ):
            raise ValueError("MCP OAuth audience must match the public /mcp resource URL")
        return self
