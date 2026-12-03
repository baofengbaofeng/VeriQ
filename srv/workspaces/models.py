"""映射现行工作区、成员、邀请和服务主体的物理表，关联使用既有业务编号并保留当前角色配置。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.accounts.models import EmployeeRow
from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME


class WorkspaceRow(AttributedRow):
    """保存工作区稳定编号、归档状态和有效角色策略，查询可附带当前成员角色用于计算可见结果。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    archived: models.BooleanField[bool, bool] = models.BooleanField()
    role_policy = models.JSONField()
    member_role: str
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """工作区投影以唯一业务编号作为成员、通知与资源的共享引用，角色策略随现有物理行保存。"""

        db_table = "veriq_workspaces"


class MemberRow(AttributedRow):
    """将员工与工作区绑定，记录当前角色和成员状态，员工关联使用业务编号以保留既有接口标识。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user: models.ForeignKey[EmployeeRow, EmployeeRow] = models.ForeignKey(
        EmployeeRow,
        to_field="business_id",
        db_column="user_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    user_id: str
    role: models.CharField[str, str] = models.CharField(max_length=16)
    status: models.CharField[str, str] = models.CharField(max_length=16)

    class Meta(AttributedRow.Meta):
        """成员关系使用员工业务编号联结工作区成员和员工目录，物理外键及删除动作仍由迁移定义。"""

        db_table = "veriq_workspace_members"


class InvitationRow(AttributedRow):
    """工作区邀请按目标邮箱和预期角色生成，存储邀请摘要、过期时间以及独立的消费与撤销状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    role: models.CharField[str, str] = models.CharField(max_length=16)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    consumed: models.BooleanField[bool, bool] = models.BooleanField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    state: str

    class Meta(AttributedRow.Meta):
        """邀请通过工作区业务编号绑定现行邀请表，状态投影结合有效期、消费和撤销字段供列表读取。"""

        db_table = "veriq_workspace_invites"


class ServiceAccountRow(AttributedRow):
    """服务账号归属于工作区并保存用于授权复核的发起人，令牌授权同时检查账号当前的停用状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """服务账号映射现行工作区机器主体表，令牌通过账号业务编号关联并复核工作区和发起人。"""

        db_table = "veriq_service_accounts"


class ServiceTokenRow(AttributedRow):
    """服务令牌保存摘要、用途、操作与计划范围，消费和撤销时刻以各自标志表达缺值与真实时间。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    service_account_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    purpose: models.CharField[str, str] = models.CharField(max_length=40)
    operation_scopes = models.JSONField(null=True)
    plan_scopes = models.JSONField(null=True)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    consumed_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_consumed_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    revoked_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_revoked_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """服务令牌按关联账号写入现行凭据表，令牌目的及授权范围不需要通过员工浏览器会话恢复。"""

        db_table = "veriq_service_tokens"
