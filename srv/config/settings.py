"""Validate control-plane runtime configuration, including the MySQL database, production HTTPS.

Master-key rotation ring, and SMTP credential and TLS constraints.

Configuration source precedence is JSON file, VERIQ_* environment variables, and CLI overrides; SecretStr fields stay
masked until operator_config_values expands them. Runtime parameters such as artifact/AI/capacity slots are also
declared centrally here so service layers read them without implicit defaults scattered elsewhere.
"""

import json
import os
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from srv.resources.datasets.connection import DatasetConnection
from srv.accounts.auth.oauth_settings import EmployeeOAuthSettings, McpSettings
from srv.persistence.mysql_url import parse_mysql_url
from srv.quality.git_mirror import GitMirrorPath, GitMirrorURL
from srv.quality.system_log_sources import SystemLogSource, SystemLogSourceKey


class Settings(BaseModel):
    """Strongly typed control-plane configuration model; extra=forbid.

    Production additionally enforces an HTTPS public origin and SMTP TLS.
    """

    model_config = ConfigDict(extra="forbid")
    database_url: SecretStr
    public_url: str
    master_key: SecretStr
    master_key_id: str = Field(default="primary", pattern=r"^[A-Za-z0-9_-]{1,80}$")
    previous_master_keys: dict[str, SecretStr] = Field(default_factory=dict)
    signing_key: SecretStr
    environment: Literal["production", "development"] = "production"
    host: str = "127.0.0.1"
    port: int = Field(default=8888, ge=1, le=65535)
    session_hours: int = Field(default=336, ge=1, le=336)
    # Absolute lifetime from the original native sign-in. Token refresh never restarts this clock.
    employee_oauth_session_hours: int = Field(default=2160, ge=1, le=2160)
    reset_minutes: int = Field(default=30, ge=1, le=60)
    employee_oauth: EmployeeOAuthSettings | None = None
    mcp: McpSettings | None = None

    bundle_issuer_path: str | None = None
    bundle_lifetime_days: int = Field(default=30, ge=1, le=365)
    approved_engine_inventory_path: str | None = None
    # Local release directories and program paths enable in-service compilation; startup verifies the configuration and
    # limits in-process concurrency by the independent worker count.
    server_compiler_release_dir: str | None = None
    server_compiler_release_dirs: dict[str, str] = Field(default_factory=dict)
    server_compiler_node_path: str | None = None
    server_compiler_npm_cli_path: str | None = None
    server_compiler_tsx_path: str | None = None
    server_compiler_workers: int = Field(default=1, ge=1, le=100)
    # The validation engine selection affects only snapshots created afterward, and the existing development version is
    # kept by default; production operations must first promote a complete new release before switching the
    # configuration, while old jobs, signed bundles, and publish receipts keep the version identity frozen at creation.
    validation_engine_version: str = Field(
        default="0.1.0", pattern=r"^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$"
    )
    artifact_backend: Literal["INLINE", "FILE", "S3"] = "INLINE"
    artifact_directory: str = "var/veriq/artifacts"
    audit_spool_directory: str | None = None
    readiness_trigger_routine: bool = False
    artifact_retention_days: int = Field(default=30, ge=1, le=3650)
    artifact_success_retention_days: int = Field(default=14, ge=1, le=3650)
    artifact_s3_bucket: str | None = None
    artifact_s3_endpoint: str | None = None
    artifact_s3_region: str = "us-east-1"
    readiness_s3_strategy: Literal["disabled", "read-object", "head-bucket"] = "disabled"
    readiness_s3_object_key: str | None = None
    readiness_s3_object_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    readiness_s3_object_size: int = Field(default=0, ge=0, le=1048576)
    metadata_retention_days: int = Field(default=90, ge=1, le=3650)
    export_retention_days: int = Field(default=14, ge=1, le=3650)
    upload_retention_days: int = Field(default=1, ge=1, le=3650)
    # The reference graph must complete as a whole before cache unreachability can be decided, so explicitly cap root
    # rows, nodes, and total bytes instead of using a partial graph when over limit; larger workspaces can only have
    # these budgets raised by an operator based on available memory, and any overflow keeps all candidates and records
    # the audit reason.
    lifecycle_graph_max_rows: int = Field(default=2048, ge=1, le=100000)
    lifecycle_graph_max_nodes: int = Field(default=2048, ge=1, le=100000)
    lifecycle_graph_max_bytes: int = Field(default=8388608, ge=1024, le=268435456)
    runtime_job_slots: int = Field(default=1, ge=1, le=100)
    compile_slots: int = Field(default=2, ge=1, le=100)
    cleanup_slots: int = Field(default=2, ge=1, le=100)

    dataset_connections: dict[str, DatasetConnection] = Field(default_factory=dict)
    quality_log_sources: dict[SystemLogSourceKey, SystemLogSource] = Field(
        default_factory=dict, max_length=32
    )
    quality_git_mirrors: dict[GitMirrorURL, GitMirrorPath] = Field(
        default_factory=dict, max_length=32
    )
    quality_log_roots: list[GitMirrorPath] = Field(default_factory=list, max_length=32)
    quality_evidence_database_targets: list[str] = Field(default_factory=list, max_length=64)
    quality_database_ca_bundle: GitMirrorPath | None = None
    quality_elk_ca_bundle: GitMirrorPath | None = None
    quality_evidence_https_origins: list[str] = Field(default_factory=list, max_length=64)
    quality_evidence_ssh_hosts: dict[str, str] = Field(default_factory=dict, max_length=64)
    quality_git_checkout_root: GitMirrorPath | None = None

    ai_allowed_base_urls: list[str] = Field(
        default_factory=lambda: ["https://api.openai.com/v1", "https://api.anthropic.com/v1"],
        max_length=20,
    )

    smtp_host: str | None = None
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_from: str | None = None
    smtp_username: SecretStr | None = None
    smtp_password: SecretStr | None = None
    smtp_security: Literal["starttls", "tls", "none"] = "starttls"
    smtp_timeout: int = Field(default=10, ge=1, le=30)

    @property
    def attachment_backend(self) -> Literal["INLINE", "S3"]:
        """Write new binary evidence to MySQL or the configured shared object store."""
        if self.artifact_s3_bucket or self.artifact_backend == "S3":
            return "S3"
        return "INLINE"

    @model_validator(mode="after")
    def production_origin(self) -> "Settings":
        """Cross-validate the master-key ring, the production public origin, and the complete SMTP configuration.

        Rejecting any insecure or incomplete combination.
        """
        if self.readiness_s3_strategy == "read-object" and (
            not self.readiness_s3_object_key or not self.readiness_s3_object_sha256
        ):
            raise ValueError("S3 read-object readiness requires an explicit object key and hash")
        if self.master_key_id in self.previous_master_keys:
            raise ValueError("Active key id must not appear in previous keys")
        for value in self.previous_master_keys.values():
            self.key(value)
        if self.environment == "production" and not self.public_url.startswith("https://"):
            raise ValueError("Production requires HTTPS public URL")
        if self.environment == "production" and any(
            source.development_only for source in self.quality_log_sources.values()
        ):
            raise ValueError("Production log sources require HTTPS")
        if (
            self.environment == "production"
            and self.employee_oauth
            and any(
                not value.startswith("https://")
                for value in (
                    self.employee_oauth.issuer,
                    self.employee_oauth.jwks_url,
                    self.employee_oauth.introspection_url,
                )
            )
        ):
            raise ValueError("Production OAuth requires HTTPS endpoints")
        if self.mcp:
            if self.employee_oauth and self.employee_oauth.audience == self.mcp.oauth.audience:
                raise ValueError("MCP and desktop must use distinct OAuth audiences")
            if self.environment == "production" and any(
                not value.startswith("https://")
                for value in (
                    self.mcp.resource_url,
                    self.mcp.oauth.issuer,
                    self.mcp.oauth.jwks_url,
                    self.mcp.oauth.introspection_url,
                )
            ):
                raise ValueError("Production MCP requires HTTPS endpoints")
        self._validate_smtp()
        return self

    def _validate_smtp(self) -> None:
        """Enforce sender, paired credentials and TLS for the configured SMTP host."""
        if self.smtp_host:
            sender = self.smtp_from or ""
            if not sender or "@" not in sender or any(c in sender for c in "\r\n"):
                raise ValueError("SMTP requires a valid sender address")
            if bool(self.smtp_username) != bool(self.smtp_password):
                raise ValueError("SMTP username and password must be configured together")
            if self.environment == "production" and self.smtp_security == "none":
                raise ValueError("Production SMTP requires TLS")
        elif self.smtp_from or self.smtp_username or self.smtp_password:
            raise ValueError("SMTP host is required when delivery is configured")

    @field_validator("database_url")
    @classmethod
    def database(cls, v: SecretStr) -> SecretStr:
        """Validate the standard MySQL connection URL.

        Actual connection parameters are passed by the unified parser to the current Django MySQL backend.
        """
        parse_mysql_url(v.get_secret_value())
        return v

    @field_validator("master_key", "signing_key")
    @classmethod
    def key(cls, v: SecretStr) -> SecretStr:
        """The key must be an exactly 32-byte hex-encoded string; validation errors describe only the input format.

        Never echo the key.
        """
        if len(v.get_secret_value()) != 64:
            raise ValueError("Key must contain 32 bytes encoded as hex")
        if len(bytes.fromhex(v.get_secret_value())) != 32:
            raise ValueError("Key must encode 32 bytes")
        return v

    @field_validator("public_url")
    @classmethod
    def url(cls, v: str) -> str:
        """The public URL must be an HTTP(S) origin with no user info, query, or fragment.

        Trailing slashes are stripped.
        """
        u = urlsplit(v)
        if (
            u.scheme not in {"http", "https"}
            or not u.hostname
            or any((u.username, u.password, u.query, u.fragment))
            or u.path not in {"", "/"}
        ):
            raise ValueError("Public URL must be an HTTP(S) origin")
        return v.rstrip("/")


def resolve_settings_values(path: Path, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Merge the configuration file, VERIQ_* environment variables.

    CLI overrides into a raw dictionary for Settings validation.
    """
    values = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(values, dict):
        raise ValueError("Configuration must be a JSON object")
    for key in dict(Settings.model_fields):
        if (value := os.environ.get("VERIQ_" + key.upper())) is not None:
            values[key] = (
                json.loads(value)
                if key
                in {
                    "previous_master_keys",
                    "ai_allowed_base_urls",
                    "dataset_connections",
                    "quality_git_mirrors",
                    "quality_log_sources",
                    "quality_log_roots",
                    "quality_evidence_database_targets",
                    "quality_evidence_https_origins",
                    "quality_evidence_ssh_hosts",
                    "server_compiler_release_dirs",
                    "employee_oauth",
                    "mcp",
                }
                else value
            )
    values.update({k: v for k, v in (overrides or {}).items() if v is not None})
    return values


def load_settings(path: Path, overrides: dict[str, Any] | None = None) -> Settings:
    """Read and validate the configuration file.

    Returning a Settings instance with immutable semantics shared by the application and CLI.
    """
    return Settings.model_validate(resolve_settings_values(path, overrides))


def operator_config_values(value: Any) -> Any:
    """Recursively expand SecretStr values into a plaintext.

    JSON-serializable structure that can be written back to the operator configuration file.
    """
    if isinstance(value, SecretStr):
        return value.get_secret_value()
    if isinstance(value, dict):
        return {key: operator_config_values(item) for key, item in value.items()}
    if isinstance(value, list):
        return [operator_config_values(item) for item in value]
    return value
