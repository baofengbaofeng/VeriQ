"""按工作区成员的有效状态、所属工作区和角色校验操作权限，并单独检查嵌套资源引用是否指向同一工作区。

服务层也可取得某项权限对应的角色，用于数据库查询。私人设备的派单授权由设备服务核验。
"""

from dataclasses import dataclass
from enum import StrEnum

from srv.core.problem import Problem


@dataclass(frozen=True)
class WorkspaceScope:
    """工作区授权边界值对象：所有嵌套引用与下载都必须绑定到同一 workspace_id；不可变 dataclass，用作后续 authorize
    调用的作用域参数。
    """

    workspace_id: str


@dataclass(frozen=True)
class Actor:
    """已解析的工作区成员身份快照，携带角色与 active 状态供后续 Permission 判定使用；active=False 时任何
    Permission.require 都会失败。
    """

    user_id: str
    workspace_id: str
    role: str
    active: bool = True
    permissions: frozenset["Permission"] | None = None

    def allows(self, permission: "Permission") -> bool:
        """先检查成员有效状态，再按已装载的工作区授权快照判定能力，内部默认主体沿用内置角色权限。"""
        if not self.active:
            return False
        if self.permissions is not None:
            return permission in self.permissions
        return self.role in _ROLES.get(permission, set())


class Permission(StrEnum):
    """工作区能力枚举：VIEW 到 OWNERSHIP 映射不同角色集合，PRIVATE_DISPATCH 由设备服务单独核验；PRIVATE_DISPATCH
    角色表为空，强制走设备服务显式检查。
    """

    VIEW = "view"
    EDIT = "edit"
    EXECUTE = "execute"
    DOWNLOAD = "download"
    PUBLISH = "publish"
    MANAGE_ENVIRONMENT = "manage_environment"
    MANAGE_MEMBERS = "manage_members"
    MANAGE_WORKSPACE = "manage_workspace"
    OWNERSHIP = "ownership"
    PRIVATE_DISPATCH = "private_dispatch"
    MANAGE_ROLE_POLICY = "manage_role_policy"
    READ_AUDIT = "read_audit"
    READ_SECURITY_AUDIT = "read_security_audit"


_ROLES = {
    Permission.VIEW: {"OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"},
    Permission.EDIT: {"OWNER", "ADMIN", "EDITOR"},
    Permission.EXECUTE: {"OWNER", "ADMIN", "EDITOR", "EXECUTOR"},
    Permission.DOWNLOAD: {"OWNER", "ADMIN", "EDITOR", "EXECUTOR"},
    Permission.PUBLISH: {"OWNER", "ADMIN"},
    Permission.MANAGE_ENVIRONMENT: {"OWNER", "ADMIN"},
    Permission.MANAGE_MEMBERS: {"OWNER", "ADMIN"},
    Permission.MANAGE_WORKSPACE: {"OWNER", "ADMIN"},
    Permission.OWNERSHIP: {"OWNER"},
    # 设备所有权与显式授权由 Runtime/设备服务另行校验，角色表留空以免角色身份被误用为私人设备派单授权。
    Permission.PRIVATE_DISPATCH: set(),
    Permission.MANAGE_ROLE_POLICY: {"OWNER"},
    Permission.READ_AUDIT: {"OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"},
    Permission.READ_SECURITY_AUDIT: {"OWNER"},
}


class Authorization:
    """工作区权限门面：对照角色表拒绝越权，并拦截跨 Workspace 的嵌套引用；静态方法门面，不持有会话状态，
    便于在服务层复用。
    """

    @staticmethod
    def roles(permission: Permission) -> tuple[str, ...]:
        """返回稳定排序的角色集合，使集合式授权查询沿用单账号检查的权限规则，避免数据库与应用角色表各自演进。"""
        return tuple(sorted(_ROLES.get(permission, set())))

    @staticmethod
    def require(actor: Actor, scope: WorkspaceScope, permission: Permission) -> None:
        """校验 Actor 仍属当前 Workspace 且角色落入目标 Permission 允许集合，否则抛出 403；同时核对 active、
        workspace_id 对齐与角色集合。
        """
        if actor.workspace_id != scope.workspace_id or not actor.allows(permission):
            raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")

    @staticmethod
    def require_reference(scope: WorkspaceScope, referenced_workspace_id: str) -> None:
        """强制嵌套资源引用不得逃逸当前 Workspace，跨边界引用映射为 422 INVALID_REFERENCE；用于嵌套资源引用，
        错误码区别于权限 403。
        """
        if scope.workspace_id != referenced_workspace_id:
            raise Problem(422, "INVALID_REFERENCE", "Reference belongs to another Workspace")
