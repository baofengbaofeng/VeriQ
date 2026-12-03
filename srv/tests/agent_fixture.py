"""Verify the Agent's native cross-domain commands with a real private session and installation lock.

Preserve the real execution order of post-commit callbacks.
"""

from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def native_agent_action(client, db, workspace_id, employee_id, settings):
    """Establish an employee conversation and access domain commands under the caller-owned installation lock.

    Use the current member, employee, and private session inside that installation-lock transaction.
    """
    response = await client.post(
        f"/api/v1/workspaces/{workspace_id}/agent/sessions", json={"title": "Resource action"}
    )
    assert response.status_code == 201, response.text
    session_id = response.json()["data"]["id"]
    alias = orm_alias(settings)
    from srv.accounts.models import EmployeeRow
    from srv.agent.services.agent_confirmation_orm import AgentConfirmation
    from srv.agent.services.agent_model_turn_orm import owned_session
    from srv.workspaces.services.access_orm import authorize_workspace_member

    async def run(operation, *arguments):
        after_commit = []

        def execute():
            employee = EmployeeRow.objects.using(alias).get(business_id=employee_id, disabled=False)
            scope = authorize_workspace_member(alias, employee_id, workspace_id)
            owned = owned_session(alias, workspace_id, employee_id, session_id)
            confirmation = AgentConfirmation(
                alias, settings, db, scope, employee, owned, after_commit.append
            )
            return operation(confirmation, *arguments)

        result = await run_orm_transaction(alias, execute, lock_installation=True)
        for callback in after_commit:
            await callback()
        return result

    return run
