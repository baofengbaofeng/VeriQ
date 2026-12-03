"""员工 OAuth 适配器只接受部署方明确配置的身份端点与员工映射，不自动注册用户或信任令牌指定的取钥地址。"""

from urllib.parse import urlsplit
from uuid import UUID
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator


class EmployeeOAuthSettings(BaseModel):
    """固定资源受众、原生客户端与外部验证端点，秘密仅供资源服务器 introspection 使用且不进入公开配置。"""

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
        """生产身份端点必须是完整 HTTPS 地址，开发 loopback 由外层 Settings 再限制，始终拒绝凭据和改向参数。"""
        url = urlsplit(value)
        local = url.hostname in {"127.0.0.1", "localhost", "::1"}
        if (
            not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
            or "\\" in value
            or any(c.isspace() for c in value)
            or not (url.scheme == "https" or (url.scheme == "http" and local))
        ):
            raise ValueError("OAuth endpoint must use HTTPS or development loopback")
        return value.rstrip("/")

    @field_validator("subjects")
    @classmethod
    def employees(cls, value: dict[str, str]) -> dict[str, str]:
        """员工身份只能绑定现有平台 UUID，未知主题或空标识不能通过邮箱推断归属，也不能在首次登录时自动开户。"""
        if any(not subject or len(subject) > 256 for subject in value):
            raise ValueError("OAuth subject is invalid")
        return {subject: str(UUID(user)) for subject, user in value.items()}

    def public(self) -> dict[str, str]:
        """桌面只得到系统浏览器授权所需的公开字段，静态员工映射和 introspection 密码始终留在控制服务。"""
        return {
            "issuer": self.issuer,
            "clientId": self.client_id,
            "audience": self.audience,
            "scope": f"openid offline_access {self.scope}",
        }


class McpSettings(BaseModel):
    """为 MCP 单独配置资源受众和员工客户端范围，避免桌面令牌因共享员工映射而获得入口权限。"""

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
        """先限制各工作区可公开的变量键格式和数量，再将工作区 UUID 转为服务端索引使用的规范拼写。"""
        from srv.core.contracts import validate_schema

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
        """将工作区和已发布环境版本统一为 UUID 格式，运行时只按部署配置中的确切版本判断草稿调试资格。"""
        return {
            str(UUID(workspace)): tuple(str(UUID(environment)) for environment in environments)
            for workspace, environments in value.items()
        }

    @model_validator(mode="after")
    def validate_profile(self) -> "McpSettings":
        """资源 URL 必须精确指向公开的 /mcp 路径并匹配令牌受众，开发环境沿用环回 HTTP 例外。"""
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
