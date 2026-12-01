"""直接调用真实成员删除处理器核对身份围栏，数据库边界使用替身，避免清理正在使用的本地开发数据。"""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from veriq_server.auth.authorization import Actor
from veriq_server.handlers import workspace
from veriq_server.service import Problem


@pytest.mark.parametrize("role", ["OWNER", "ADMIN"])
@pytest.mark.parametrize("self_target", [True, False])
async def test_member_removal_blocks_current_identity(monkeypatch, role, self_target):
    """即使其他所有者仍在，所有者和管理员也不能移除自己；移除其他成员仍沿用现有授权与写入链路。"""
    user = SimpleNamespace(id="current")
    target_id = user.id if self_target else "other"
    member = SimpleNamespace(user_id=target_id, role=role if self_target else "VIEWER")
    session = SimpleNamespace(delete=AsyncMock())

    @asynccontextmanager
    async def transaction():
        """提供处理器事务边界，测试不建立数据库连接，也不触发站点夹具的专用库重置或真实业务写入。"""
        yield session

    repository = SimpleNamespace(
        authorize=AsyncMock(return_value=(SimpleNamespace(id="space"), Actor(user.id, "space", role))),
        member=AsyncMock(return_value=member),
        protect_owner=AsyncMock(),
    )
    receipt = AsyncMock()
    audit = Mock()
    monkeypatch.setattr(workspace, "lock_installation", AsyncMock())
    monkeypatch.setattr(workspace, "WorkspaceRepository", lambda *_: repository)
    monkeypatch.setattr(workspace, "record_form_receipt", receipt)
    monkeypatch.setattr(workspace, "audit", audit)
    monkeypatch.setattr(workspace, "invalidate_inbox", AsyncMock())
    handler = SimpleNamespace(
        db=SimpleNamespace(sessions=SimpleNamespace(begin=transaction)),
        identity=AsyncMock(return_value=(user, None)),
        action="member",
        request=SimpleNamespace(headers={}),
        respond=Mock(),
    )
    if self_target:
        with pytest.raises(Problem) as error:
            await workspace.WorkspaceAPI.delete(handler, "space", target_id)
        assert error.value.status == 409
        assert error.value.code == "SELF_REMOVAL_FORBIDDEN"
        session.delete.assert_not_awaited()
        receipt.assert_not_awaited()
        audit.assert_not_called()
    else:
        await workspace.WorkspaceAPI.delete(handler, "space", target_id)
        session.delete.assert_awaited_once_with(member)
        receipt.assert_awaited_once()
        audit.assert_called_once()
