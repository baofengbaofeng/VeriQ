"""Manage the complete workspace built-in role authorization matrix.

It validates update versions and owner recovery permissions, and provides the view scope shared by
lists and notifications.
"""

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
    """Validate the complete authorization matrix against the fixed five built-in roles.

    Capability enums and duplicates are checked before converting to comparable immutable sets.
    """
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
    """Check that the owner keeps the fixed recovery capabilities.

    Ownership and policy-management permissions are only assigned to the owner to preserve the
    recovery path.
    """
    return OWNER_FIXED <= grants["OWNER"] and all(
        not (grants[role] & OWNER_ONLY) for role in ROLES[1:]
    )


@dataclass(frozen=True)
class RolePolicy:
    """Represent the validated workspace role matrix and concurrency version.

    Domain authorization, permission configuration, and authorization responses share the same
    capability catalog.
    """

    version: int
    by_role: dict[str, frozenset[Permission]]

    @classmethod
    def load(cls, value: Any) -> "RolePolicy":
        """Read the workspace's persisted role matrix and version.

        An empty object uses the built-in initial policy, and a stored corrupted policy is treated as
        a service error.
        """
        if value == {}:
            return cls(1, DEFAULTS.copy())
        try:
            if not isinstance(value, dict):
                raise ValueError
            version = value.get("version")
            grants = _roles(value.get("roles"))
            if (
                not isinstance(version, int) or isinstance(version, bool)
            ) or not 1 <= version <= MAX_POLICY_VERSION:
                raise ValueError
            if not _valid_owner(grants):
                raise ValueError
        except ValueError:
            raise Problem(503, "INVALID_ROLE_POLICY", "Workspace role policy is invalid") from None
        return cls(version, grants)

    def grants(self, role: str) -> frozenset[Permission]:
        """Look up the effective permissions of a built-in role in the current matrix.

        Unknown roles map to an empty set; both member authorization and response projection use
        this.
        """
        return self.by_role.get(role, frozenset())

    def storage(self) -> dict[str, Any]:
        """Export the version and role permissions writable to the workspace's current policy field.

        Permission names are stably ordered for comparison, migration, and audit.
        """
        return {"version": self.version, "roles": self._encoded_roles(self.by_role)}

    def payload(self) -> dict[str, Any]:
        """Return the role-configuration view of the current matrix.

        It includes the built-in default grants, configurable capability catalog, and owner-fixed
        recovery capabilities, enabling a complete update.
        """
        return {
            **self.storage(),
            "defaults": self._encoded_roles(DEFAULTS),
            "permissions": sorted(AVAILABLE),
            "ownerFixed": sorted(OWNER_FIXED),
        }

    @staticmethod
    def _encoded_roles(roles: dict[str, frozenset[Permission]]) -> dict[str, list[str]]:
        """Convert each role's enum grants into stably ordered name lists.

        Persisted policies and the public default matrix therefore use the same encoding.
        """
        return {role: sorted(str(grant) for grant in grants) for role, grants in roles.items()}

    def update(self, version: int, value: object) -> "RolePolicy":
        """Accept a complete valid authorization matrix for the current version.

        After rechecking owner recovery capabilities and permission boundaries, produce the next
        concurrency version.
        """
        if (
            (not isinstance(version, int) or isinstance(version, bool))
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
