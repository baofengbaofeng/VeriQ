"""映射现行 Agent 私有会话、轮次、任务、回执和模型选择表，保留工作区及员工的业务身份。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, PublishedRow
from srv.persistence.optional_values import ABSENT_TIME


class AgentSessionRow(AttributedRow):
    """Agent 会话由工作区和员工共同限定，保留会话标题、人工锁定状态与归档标志供历史读取。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    title: models.CharField[str, str] = models.CharField(max_length=160)
    title_locked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    archived: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        """会话表以唯一业务编号供轮次关联，调用者仍需同时核对所属员工与工作区才能读取私有历史。"""

        db_table = "veriq_agent_sessions"


class AgentTurnRow(PublishedRow):
    """通知与表单回执从该轻量轮次投影检查会话归属、结算状态及轮次冻结的工作区能力标识。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session: models.ForeignKey[AgentSessionRow, AgentSessionRow] = models.ForeignKey(
        AgentSessionRow,
        to_field="business_id",
        db_column="session_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    status: models.CharField[str, str] = models.CharField(max_length=16)
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)

    class Meta(PublishedRow.Meta):
        """轮次授权查询与历史投影共用原有物理行，通过会话业务编号恢复通知和表单回执的私有归属。"""

        db_table = "veriq_agent_turns"


class AgentHistoryTurnRow(AttributedRow):
    """历史轮次保存消息、回复、提议和回执，保留模型尝试、供应商修订与关联运行的存在标志。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_revision: models.IntegerField[int, int] = models.IntegerField()
    has_provider_revision: models.BooleanField[bool, bool] = models.BooleanField()
    related_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_related_run_id: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    text: models.TextField[str, str] = models.TextField()
    status: models.CharField[str, str] = models.CharField(max_length=16)
    reply: models.TextField[str | None, str | None] = models.TextField(null=True)
    error_code: models.CharField[str, str] = models.CharField(max_length=80)
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField()
    proposal = models.JSONField(null=True)
    receipt = models.JSONField(null=True)
    reasoning_summary: models.TextField[str | None, str | None] = models.TextField(null=True)
    steps = models.JSONField(null=True)
    attachments = models.JSONField(null=True)
    attachment_fingerprint: models.CharField[str, str] = models.CharField(max_length=64)
    has_attachment_fingerprint: models.BooleanField[bool, bool] = models.BooleanField()
    delegation_mode: models.CharField[str, str] = models.CharField(max_length=8)
    has_delegation_mode: models.BooleanField[bool, bool] = models.BooleanField()
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)
    has_workspace_capability: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        """历史投影与轻量轮次复用物理表，保存的摘要与关联信息由会话授权和回执策略共同裁决。"""

        db_table = "veriq_agent_turns"


class AgentTaskRow(AttributedRow):
    """后台任务以私有会话、关联运行与请求号恢复处理，记录分析请求、尝试编号和下一次检查时刻。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=48)
    mode: models.CharField[str, str] = models.CharField(max_length=6)
    state: models.CharField[str, str] = models.CharField(max_length=12)
    error_code_value: models.CharField[str, str] = models.CharField(
        db_column="error_code", max_length=80
    )
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_requested: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_analysis_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis = models.JSONField(null=True)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    next_check_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_next_check_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """任务映射沿用私有会话和运行的业务编号，待分析任务可凭状态与检查时刻恢复后台处理。"""

        db_table = "veriq_agent_tasks"

    @property
    def error_code(self) -> str | None:
        """按存在标志恢复私有任务的错误码，列表与后台接续可区分还未记录错误及已记录的失败原因。"""
        return self.error_code_value if self.has_error_code else None


class FormReceiptRow(AttributedRow):
    """保存轮次确认后的固定操作与目标编号，可选修订让回执重放仍能指向当时实际完成的版本。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    turn_id: models.CharField[str, str] = models.CharField(max_length=36)
    action: models.CharField[str, str] = models.CharField(max_length=64)
    target_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_revision: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """回执按轮次业务编号关联已结算操作，持久化目标与修订供原会话的幂等重放和历史投影读取。"""

        db_table = "veriq_agent_form_receipts"


class AgentSettingsRow(AttributedRow):
    """保存工作区默认模型及 Agent 专用模型的独立选择，存在标志区分显式配置与缺省选择。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    default_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_default_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    agent_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_agent_provider_id: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        """每个工作区设置行独立映射两类供应商编号，当前授权与供应商可用性仍由模型领域核对。"""

        db_table = "veriq_agent_settings"
