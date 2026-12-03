"""使用真实私有会话和安装锁验证 Agent 的原生跨领域命令，保留提交后回调的真实执行顺序。"""

from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def native_agent_action(client, db, workspace_id, employee_id, settings):
    """建立真实员工对话，在调用方拥有的安装锁事务里使用当前成员、员工和私有会话访问领域命令。"""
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
