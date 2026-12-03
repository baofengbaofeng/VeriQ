"""映射现行设备、工作区绑定、显式授权及凭据物理表，设备和工作区关系使用现有业务编号。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME


class RuntimeRow(AttributedRow):
    """设备目录保留位置、信任与能力，员工和服务账号所有权分别以存在标志表示，便于授权查询。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    location: models.CharField[str, str] = models.CharField(max_length=24)
    trust_status: models.CharField[str, str] = models.CharField(max_length=24)
    owner_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_user_id: models.BooleanField[bool, bool] = models.BooleanField()
    owner_service_account_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_service_account_id: models.BooleanField[bool, bool] = models.BooleanField()
    capabilities = models.JSONField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    last_seen_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_last_seen_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """设备的唯一业务编号是工作区绑定、凭据和注册结果的共享标识，数据库保留独立自增主键。"""

        db_table = "veriq_runtimes"


class RuntimeBindingRow(AttributedRow):
    """以设备和工作区业务编号存储授权绑定，区分共享、管理、密钥投递以及当前绑定是否有效。"""

    runtime: models.ForeignKey[RuntimeRow, RuntimeRow] = models.ForeignKey(
        RuntimeRow,
        to_field="business_id",
        db_column="runtime_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    runtime_id: str
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    shared_with_workspace: models.BooleanField[bool, bool] = models.BooleanField()
    allow_credential_delivery: models.BooleanField[bool, bool] = models.BooleanField()
    active: models.BooleanField[bool, bool] = models.BooleanField()
    can_manage: bool
    has_grant: bool

    class Meta(AttributedRow.Meta):
        """绑定行将设备业务编号关联到设备目录，显式投递许可沿用原列且与一般共享许可分别保存。"""

        db_table = "veriq_runtime_bindings"


class RuntimeGrantRow(AttributedRow):
    """保存员工对工作区内设备的明确授权，设备目录按工作区、设备及员工三项标识确认授权是否匹配。"""

    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)

    class Meta(AttributedRow.Meta):
        """设备授权物理行使用设备、工作区和员工三个业务标识，与一般工作区成员角色分别映射。"""

        db_table = "veriq_runtime_grants"


class RuntimeEnrollmentRow(AttributedRow):
    """设备登记行分别保存审批码和轮询凭据摘要，以存在标志记录已批准设备及最近轮询的可选时刻。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_code_hash: models.CharField[str, str] = models.CharField(max_length=64)
    device_code_hash: models.CharField[str, str] = models.CharField(max_length=64)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    capabilities = models.JSONField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_runtime_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    last_polled_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_last_polled_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    consumed: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """登记物理表区分审批码摘要与机器轮询摘要，批准后关联设备编号，最终保留消费与到期状态。"""

        db_table = "veriq_runtime_enrollments"


class RuntimeTokenRow(AttributedRow):
    """设备令牌绑定工作区和设备，存储摘要、到期时间及撤销状态，并以轮换请求和后继摘要支持重放。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    rotation_request_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_rotation_request_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    successor_hash: models.CharField[str, str] = models.CharField(max_length=64, default="")
    has_successor_hash: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """令牌代际沿用现行凭据物理表，轮换后保留前代记录以复核相同请求及防止撤销凭据继续访问。"""

        db_table = "veriq_runtime_tokens"
