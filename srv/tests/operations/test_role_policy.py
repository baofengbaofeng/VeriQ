"""Verify built-in grants, configuration updates, and owner recovery permissions."""

import pytest
from srv.accounts.auth.authorization import Actor, Authorization, Permission, WorkspaceScope
from srv.accounts.auth.role_policy import RolePolicy
from srv.core.problem import Problem


def test_default_roles_and_workspace_override_are_independent():
    defaults = RolePolicy.load({})
    assert Permission.PUBLISH in defaults.grants("ADMIN")
    assert Permission.PUBLISH not in defaults.grants("EDITOR")
    proposed = defaults.payload()["roles"]
    proposed["EDITOR"].append("publish")
    updated = defaults.update(1, proposed)
    assert updated.version == 2
    assert Permission.PUBLISH in updated.grants("EDITOR")
    assert Permission.PUBLISH not in RolePolicy.load({}).grants("EDITOR")
    assert RolePolicy.load(updated.storage()).grants("EDITOR") == updated.grants("EDITOR")


def test_role_policy_protects_recovery_and_stale_editor():
    policy = RolePolicy.load({})
    roles = policy.payload()["roles"]
    roles["OWNER"].remove("manage_role_policy")
    with pytest.raises(Problem, match="Owner"):
        policy.update(1, roles)
    roles = policy.payload()["roles"]
    roles["EDITOR"].append("ownership")
    with pytest.raises(Problem, match="Owner"):
        policy.update(1, roles)
    with pytest.raises(Problem, match="changed"):
        policy.update(2, policy.payload()["roles"])


def test_effective_grants_replace_builtin_decision_and_fail_closed():
    scope = WorkspaceScope("workspace")
    actor = Actor("user", scope.workspace_id, "ADMIN", permissions=frozenset({Permission.VIEW}))
    Authorization.require(actor, scope, Permission.VIEW)
    with pytest.raises(Problem, match="permission"):
        Authorization.require(actor, scope, Permission.PUBLISH)
    with pytest.raises(Problem, match="policy"):
        RolePolicy.load({"version": 2, "roles": {"ADMIN": ["all"]}})
