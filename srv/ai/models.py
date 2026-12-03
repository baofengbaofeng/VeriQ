"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, WorkspaceMetricRow


class AiProviderRow(AttributedRow):
    """模型供应商配置按工作区和修订保存，加密材料记录密钥版本，公开密钥字段表示是否配置。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.IntegerField[int, int] = models.IntegerField()
    config = models.JSONField()
    public_base_url: models.TextField[str, str] = models.TextField()
    has_public_base_url: models.BooleanField[bool, bool] = models.BooleanField()
    enabled: models.BooleanField[bool, bool] = models.BooleanField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    key_version: models.CharField[str, str] = models.CharField(max_length=36)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    key_configured: bool

    class Meta(AttributedRow.Meta):
        """供应商物理表保留加密列和配置修订，历史生成以稳定的供应商业务编号读取其所属工作区。"""

        db_table = "veriq_ai_providers"


class AiGenerationRow(WorkspaceMetricRow):
    """生成记录保留供应商、发起人和请求摘要以支持幂等，按预算月份记录预留额度和已知实际费用。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    actor_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    month: models.CharField[str, str] = models.CharField(max_length=7)
    status: models.CharField[str, str] = models.CharField(max_length=20)
    purpose: models.CharField[str, str] = models.CharField(max_length=24)
    reserved_micros: models.BigIntegerField[int, int] = models.BigIntegerField()
    cost_micros: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_cost_micros: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    data = models.JSONField()

    class Meta(WorkspaceMetricRow.Meta):
        """实际费用的存在标志映射物理计费记录，聚合通过关联供应商工作区限定可见的预算数据。"""

        db_table = "veriq_ai_generations"
