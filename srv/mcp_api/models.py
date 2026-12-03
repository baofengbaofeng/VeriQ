"""映射现行 MCP 审批物理表，使用员工、工作区与冻结载荷摘要区分审阅、决定及原授权提交。"""

from __future__ import annotations

from datetime import datetime

from django.db import models

from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME


class McpReviewRow(AttributedRow):
    """工具审批将发起员工与工作区绑定，以契约版本和正文摘要冻结待审操作并记录决定和应用时刻。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    employee_id: models.CharField[str, str] = models.CharField(max_length=36)
    grant_key: models.CharField[str, str] = models.CharField(max_length=64)
    tool_name: models.CharField[str, str] = models.CharField(max_length=128)
    client_request_id: models.CharField[str, str] = models.CharField(max_length=36)
    input_hash: models.CharField[str, str] = models.CharField(max_length=64)
    operation_name: models.CharField[str, str] = models.CharField(max_length=128)
    contract_version: models.IntegerField[int, int] = models.IntegerField()
    payload_hash: models.CharField[str, str] = models.CharField(max_length=64)
    payload = models.JSONField()
    receipt = models.JSONField(null=True)
    status: models.CharField[str, str] = models.CharField(max_length=20)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    decided_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_decided_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    applied_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_applied_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """将 MCP 网页与协议审批共享的操作记录映射到同一张物理表，以唯一业务编号查找审批。"""

        db_table = "veriq_mcp_operations"
