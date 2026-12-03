"""映射现行资源包表及已保存的历史读取记录。"""

from __future__ import annotations

from datetime import datetime

from django.db import models

from srv.core.models import WorkspaceMetricRow


class BundleRow(WorkspaceMetricRow):
    """读取历史资源包的工作区、草稿标记与校验状态，保留归档和清单摘要以及冻结快照来源。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    manifest_hash: models.CharField[str, str] = models.CharField(max_length=64)
    archive_hash: models.CharField[str, str] = models.CharField(max_length=64)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    contains_draft: models.BooleanField[bool, bool] = models.BooleanField()
    validation_status: models.CharField[str, str] = models.CharField(max_length=20)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(WorkspaceMetricRow.Meta):
        """将历史资源包投影绑定到现行物理表，按工作区读取历史记录时沿用原业务编号和创建时刻。"""

        db_table = "veriq_bundles"


class BundleExportRow(WorkspaceMetricRow):
    """保留历史导出的操作状态以及保护归档与冻结摘要所需的引用。"""

    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_bundle_id: models.BooleanField[bool, bool] = models.BooleanField()
    state: models.CharField[str, str] = models.CharField(max_length=16)
    authority = models.JSONField()

    class Meta(WorkspaceMetricRow.Meta):
        """按现行导出事实读取归档保留条件。"""

        db_table = "veriq_bundle_exports"
