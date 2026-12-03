"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow


class TableQueryContextRow(AttributedRow):
    """临时表上下文属于指定员工与工作区，保存工作副本修订、配额字节和到期时刻供分页锁内核对。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    kind: models.CharField[str, str] = models.CharField(max_length=24)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    byte_count: models.BigIntegerField[int, int] = models.BigIntegerField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """查询上下文按唯一业务编号与临时数据行关联，配额与修订通过控制面事务处理现行物理行。"""

        db_table = "veriq_table_queries"


class TableQueryValueRow(AttributedRow):
    """临时数据行以查询上下文和业务行编号定位，保存稳定顺序、结构化值与后台搜索所需的文本。"""

    query_id: models.CharField[str, str] = models.CharField(max_length=36)
    row_id: models.CharField[str, str] = models.CharField(max_length=160)
    position: models.IntegerField[int, int] = models.IntegerField()
    value = models.JSONField()
    search_text: models.TextField[str, str] = models.TextField()

    class Meta(AttributedRow.Meta):
        """临时行物理表沿用上下文业务编号联结及位置字段，计数和取页在工作副本修订锁内完成。"""

        db_table = "veriq_table_query_rows"
