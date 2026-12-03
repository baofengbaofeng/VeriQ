"""管理完整的工作区内置角色授权矩阵，校验更新版本和所有者恢复权限，并提供列表与通知共用的查看范围。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


from srv.core.problem import Problem
from srv.accounts.auth.authorization import Authorization, Permission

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
    """按固定的五个内置角色验证完整授权矩阵，校验能力枚举及重复项后转换为可比较的不可变集合。"""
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
    """检查所有者保有固定恢复能力，并保证所有权及策略管理权限只分配给所有者以维持恢复路径。"""
    return OWNER_FIXED <= grants["OWNER"] and all(
        not (grants[role] & OWNER_ONLY) for role in ROLES[1:]
    )


@dataclass(frozen=True)
class RolePolicy:
    """表示已校验的工作区角色矩阵和并发版本，供领域鉴权、权限配置和授权响应共用同一能力目录。"""

    version: int
    by_role: dict[str, frozenset[Permission]]

    @classmethod
    def load(cls, value: Any) -> "RolePolicy":
        """读取工作区持久化的角色矩阵和版本，空对象沿用内置初始策略，已存损坏策略作为服务异常处理。"""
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
        """按当前矩阵查询指定内置角色的有效权限，未知角色对应空集合，供成员授权和响应投影共同调用。"""
        return self.by_role.get(role, frozenset())

    def storage(self) -> dict[str, Any]:
        """导出可写入工作区现行策略字段的版本和角色权限，权限名称稳定排序以便比较、迁移与审计。"""
        return {"version": self.version, "roles": self._encoded_roles(self.by_role)}

    def payload(self) -> dict[str, Any]:
        """向角色配置返回当前矩阵、内置默认授权、可配置能力目录及所有者的固定恢复能力，便于完整更新。"""
        return {
            **self.storage(),
            "defaults": self._encoded_roles(DEFAULTS),
            "permissions": sorted(AVAILABLE),
            "ownerFixed": sorted(OWNER_FIXED),
        }

    @staticmethod
    def _encoded_roles(roles: dict[str, frozenset[Permission]]) -> dict[str, list[str]]:
        """将各角色的枚举授权转成稳定排序的名称列表，使持久化策略与公开默认矩阵使用同一编码。"""
        return {role: sorted(str(grant) for grant in grants) for role, grants in roles.items()}

    def update(self, version: int, value: object) -> "RolePolicy":
        """接受当前版本的完整合法授权矩阵，复核所有者恢复能力与权限边界后生成下一个并发版本。"""
        if (
            type(version) is not int
            or version != self.version
            or self.version >= MAX_POLICY_VERSION
        ):
            raise Problem(409, "POLICY_VERSION_CONFLICT", "Workspace role policy changed")
        try:
            grants = _roles(value)
        except ValueError:
            raise Problem(400, "INVALID_ROLE_GRANTS", "Invalid workspace role grants") from None
        if not _valid_owner(grants):
            raise Problem(409, "OWNER_POLICY_REQUIRED", "Owner recovery permissions are required")
        return RolePolicy(self.version + 1, grants)
