"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, PublishedRow


class InstallationRow(PublishedRow):
    """安装单例记录初始化状态、一次性安装密钥摘要与文件卷身份，为安装级事务提供固定锁定行。"""

    singleton_key: models.IntegerField[int, int] = models.IntegerField()
    initialized: models.BooleanField[bool, bool] = models.BooleanField()
    setup_secret_hash: models.CharField[str, str] = models.CharField(max_length=64)
    has_setup_secret_hash: models.BooleanField[bool, bool] = models.BooleanField()
    file_volume_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_file_volume_id: models.BooleanField[bool, bool] = models.BooleanField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """按现行单例键映射安装状态，账号、凭据与工作区等跨节点写入均可通过同一物理行协调。"""

        db_table = "veriq_installation"


class AuditRow(AttributedRow):
    """持久化操作名、已核验主体与可选目标和工作区，存在标志区分缺值与有效的来源版本编号。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    actor_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_actor_id: models.BooleanField[bool, bool] = models.BooleanField()
    target_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_target_id: models.BooleanField[bool, bool] = models.BooleanField()
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_workspace_id: models.BooleanField[bool, bool] = models.BooleanField()
    action: models.CharField[str, str] = models.CharField(max_length=80)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    source_version_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_source_version_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """操作审计映射当前事实表，工作区可见性按业务范围过滤，安装级审计可保留无工作区标记。"""

        db_table = "veriq_audit_logs"
