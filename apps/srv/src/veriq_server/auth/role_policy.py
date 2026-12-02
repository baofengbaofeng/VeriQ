"""内置角色授权目录、工作区策略与安全更新规则。"""

from dataclasses import dataclass
from typing import Any

from sqlalchemy import ColumnElement, and_, func, or_
from sqlalchemy.orm import InstrumentedAttribute

from ..service import Problem
from .authorization import Authorization, Permission

ROLES = ("OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER")
OWNER_FIXED = frozenset({Permission.OWNERSHIP, Permission.MANAGE_ROLE_POLICY, Permission.VIEW})
OWNER_ONLY = OWNER_FIXED - {Permission.VIEW}
AVAILABLE = frozenset(Permission) - {Permission.PRIVATE_DISPATCH}
DEFAULTS = {
    role: frozenset(
        permission for permission in AVAILABLE if role in Authorization.roles(permission)
    )
    for role in ROLES
}
MAX_POLICY_VERSION = 9007199254740991


def _roles(value: Any) -> dict[str, frozenset[Permission]]:
    """用统一目录验证完整策略，拒绝未知角色、能力、重复和模糊数据。"""
    if not isinstance(value, dict) or value.keys() != set(ROLES):
        raise ValueError("Invalid roles")
    result: dict[str, frozenset[Permission]] = {}
    for role, grants in value.items():
        if not isinstance(grants, list) or any(not isinstance(item, str) for item in grants):
            raise ValueError("Invalid grants")
        parsed = frozenset(Permission(grant) for grant in grants)
        if len(parsed) != len(grants) or not parsed <= AVAILABLE:
            raise ValueError("Invalid grants")
        result[role] = parsed
    return result


def _valid_owner(grants: dict[str, frozenset[Permission]]) -> bool:
    """保留恢复所有权并避免普通角色借角色管理接口提权。"""
    return OWNER_FIXED <= grants["OWNER"] and all(
        not (grants[role] & OWNER_ONLY) for role in ROLES[1:]
    )


@dataclass(frozen=True)
class RolePolicy:
    version: int
    by_role: dict[str, frozenset[Permission]]

    @classmethod
    def load(cls, value: Any) -> "RolePolicy":
        """从工作区存储读取授权，旧行的空配置表示初始默认角色。"""
        if value == {}:
            return cls(1, DEFAULTS.copy())
        try:
            if not isinstance(value, dict):
                raise ValueError
            version = value.get("version")
            grants = _roles(value.get("roles"))
            if type(version) is not int or not 1 <= version <= MAX_POLICY_VERSION:
                raise ValueError
            if not _valid_owner(grants):
                raise ValueError
        except ValueError:
            raise Problem(503, "INVALID_ROLE_POLICY", "Workspace role policy is invalid") from None
        return cls(version, grants)

    def grants(self, role: str) -> frozenset[Permission]:
        """查询单个内置角色的实际授权。"""
        return self.by_role.get(role, frozenset())

    def storage(self) -> dict[str, Any]:
        """导出持久化状态，按名称排序方便比较、迁移与审计。"""
        return {"version": self.version, "roles": self._encoded_roles(self.by_role)}

    def payload(self) -> dict[str, Any]:
        """向配置页面返回授权矩阵、授权目录及不可撤销的所有者权限。"""
        return {
            **self.storage(),
            "defaults": self._encoded_roles(DEFAULTS),
            "permissions": sorted(AVAILABLE),
            "ownerFixed": sorted(OWNER_FIXED),
        }

    @staticmethod
    def _encoded_roles(roles: dict[str, frozenset[Permission]]) -> dict[str, list[str]]:
        """将授权枚举导出为普通字符串。"""
        return {role: sorted(str(grant) for grant in grants) for role, grants in roles.items()}

    def update(self, version: int, value: object) -> "RolePolicy":
        """仅接受当前版本的合法授权配置。"""
        if type(version) is not int or version != self.version or self.version >= MAX_POLICY_VERSION:
            raise Problem(409, "POLICY_VERSION_CONFLICT", "Workspace role policy changed")
        try:
            grants = _roles(value)
        except ValueError:
            raise Problem(400, "INVALID_ROLE_GRANTS", "Invalid workspace role grants") from None
        if not _valid_owner(grants):
            raise Problem(409, "OWNER_POLICY_REQUIRED", "Owner recovery permissions are required")
        return RolePolicy(self.version + 1, grants)


def permits_workspace_view(
    policy: InstrumentedAttribute[dict[str, Any]],
    role: InstrumentedAttribute[str],
) -> ColumnElement[bool]:
    """将工作区查看权应用到列表、计数与通知投影，避免分页后才过滤。"""
    stored = func.json_extract(policy, func.concat("$.roles.", role))
    return or_(
        and_(func.json_type(policy) == "OBJECT", func.json_length(policy) == 0, role.in_(ROLES)),
        func.json_contains(stored, func.json_quote(str(Permission.VIEW))) == 1,
    )
