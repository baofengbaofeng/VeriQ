"""Check operation permissions by workspace member active state, workspace, and role.

Nested resource references are checked separately for pointing at the same workspace. The service
layer can also obtain the roles for a permission for database queries. Private device dispatch
authorization is verified by the device service.
"""

from dataclasses import dataclass
from enum import StrEnum

from srv.core.problem import Problem


@dataclass(frozen=True)
class WorkspaceScope:
    """Workspace authorization boundary value object.

    All nested references and downloads must bind to the same workspace_id. It is an immutable
    dataclass used as the scope argument for later authorize calls.
    """

    workspace_id: str


@dataclass(frozen=True)
class Actor:
    """Resolved workspace membership identity snapshot.

    It carries the role and active state for later Permission checks; when active=False, any
    Permission.require fails.
    """

    user_id: str
    workspace_id: str
    role: str
    active: bool = True
    permissions: frozenset["Permission"] | None = None

    def allows(self, permission: "Permission") -> bool:
        """First check the member's active state before consulting the authorization snapshot.

        Then determine capability from the loaded workspace authorization snapshot; internal default
        subjects use the built-in role permissions.
        """
        if not self.active:
            return False
        if self.permissions is not None:
            return permission in self.permissions
        return self.role in _ROLES.get(permission, set())


class Permission(StrEnum):
    """Workspace capability enumeration covering view through ownership.

    VIEW through OWNERSHIP map to different role sets, while PRIVATE_DISPATCH is verified separately
    by the device service. The PRIVATE_DISPATCH role table is empty, forcing an explicit check
    through the device service.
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
    VIEW_DATABASE_EVIDENCE = "view_database_evidence"
    QUERY_DATABASE_EVIDENCE = "query_database_evidence"
    AUTO_DATABASE_EVIDENCE = "auto_database_evidence"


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
    # Device ownership and explicit authorization are validated separately by Runtime/device
    # services; the role table is empty so role identity is not misused as private device dispatch
    # authorization.
    Permission.PRIVATE_DISPATCH: set(),
    Permission.MANAGE_ROLE_POLICY: {"OWNER"},
    Permission.READ_AUDIT: {"OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"},
    Permission.READ_SECURITY_AUDIT: {"OWNER"},
    Permission.VIEW_DATABASE_EVIDENCE: {"OWNER", "ADMIN"},
    Permission.QUERY_DATABASE_EVIDENCE: {"OWNER", "ADMIN"},
    Permission.AUTO_DATABASE_EVIDENCE: {"OWNER", "ADMIN"},
}


class Authorization:
    """Workspace permission facade used by service-layer authorization checks.

    It rejects overreach against the role table and blocks cross-Workspace nested references. It is a
    static-method facade with no session state, making it easy to reuse in the service layer.
    """

    @staticmethod
    def roles(permission: Permission) -> tuple[str, ...]:
        """Return a stably ordered role set for set-based authorization queries.

        This follows the single-account check's permission rules and keeps the database and
        application role tables from evolving separately.
        """
        return tuple(sorted(_ROLES.get(permission, set())))

    @staticmethod
    def require(actor: Actor, scope: WorkspaceScope, permission: Permission) -> None:
        """Check the Actor still belongs to the current Workspace and the role allows the Permission.

        Otherwise a 403 is raised, after also checking active state, workspace_id alignment, and the
        role set.
        """
        if actor.workspace_id != scope.workspace_id or not actor.allows(permission):
            raise Problem(403, "WORKSPACE_FORBIDDEN", "Workspace permission required")

    @staticmethod
    def require_reference(scope: WorkspaceScope, referenced_workspace_id: str) -> None:
        """Force nested resource references to stay within the current Workspace.

        Cross-boundary references map to 422 INVALID_REFERENCE for nested resource references, with
        an error code distinct from permission 403.
        """
        if scope.workspace_id != referenced_workspace_id:
            raise Problem(422, "INVALID_REFERENCE", "Reference belongs to another Workspace")
