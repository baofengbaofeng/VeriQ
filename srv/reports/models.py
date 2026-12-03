"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import PublishedRow, WorkspaceMetricRow
from srv.persistence.optional_values import ABSENT_TIME


class OfflineImportRow(PublishedRow):
    """将历史离线运行关联到工作区、签名资源包及服务端运行，分别保存客户端声明与服务端核验结果。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    declared = models.JSONField()
    verified = models.JSONField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """导入业务编号用于关联离线尝试，原本地运行编号和资源包来源保留在现有导入物理表中。"""

        db_table = "veriq_offline_imports"


class OfflineAttemptRow(PublishedRow):
    """按导入记录和本地尝试标识保存离线结果，关联服务端用例、尝试序号与规范化的事实及文档。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    import_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    case_execution_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_no: models.IntegerField[int, int] = models.IntegerField()
    outcome: models.CharField[str, str] = models.CharField(max_length=24)
    facts = models.JSONField()
    document = models.JSONField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """离线尝试表保留本地与服务器业务标识的对应关系，报告可在对应运行范围内恢复尝试历史。"""

        db_table = "veriq_offline_attempts"


class OfflineImportUploadRow(PublishedRow):
    """离线补传记录绑定工作区、资源包和本地运行及尝试，保存制品路径、摘要、大小和上传状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    path: models.CharField[str, str] = models.CharField(max_length=240)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    size_bytes: models.IntegerField[int, int] = models.IntegerField()
    kind: models.CharField[str, str] = models.CharField(max_length=16)
    state: models.CharField[str, str] = models.CharField(max_length=16)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    content: models.BinaryField[bytes, bytes] = models.BinaryField()
    has_content: models.BooleanField[bool, bool] = models.BooleanField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    has_expired_at: models.BooleanField[bool, bool] = models.BooleanField()
    expired_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(PublishedRow.Meta):
        """将待导入文件映射到离线上传物理表，通过工作区、签名资源包与本地尝试定位对应的导入。"""

        db_table = "veriq_offline_import_uploads"


class AttemptUploadRow(WorkspaceMetricRow):
    """在线上传将内容或暂存元数据关联到当前尝试，保存大小、内容摘要以及完成和过期状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    size_bytes: models.IntegerField[int, int] = models.IntegerField()
    metadata_json = models.JSONField()
    content: models.BinaryField[bytes, bytes] = models.BinaryField(default=bytes)
    complete: models.BooleanField[bool, bool] = models.BooleanField()
    has_expired_at: models.BooleanField[bool, bool] = models.BooleanField()
    expired_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """将上传业务编号映射到尝试暂存表，完成状态和过期标记供发布流程区分可用与待清理内容。"""

        db_table = "veriq_attempt_uploads"


class ArtifactRow(WorkspaceMetricRow):
    """制品以工作区与内容摘要组织，保存大小、媒体类型和存储实例，明确区分内联内容及过期或删除。"""

    size_bytes: models.IntegerField[int, int] = models.IntegerField()
    has_expired_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    content: models.BinaryField[bytes, bytes] = models.BinaryField()
    has_content: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=16, default="INLINE")
    storage_incarnation: models.CharField[str, str] = models.CharField(max_length=36)
    has_storage_incarnation: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    media_type: models.CharField[str, str] = models.CharField(max_length=80)
    expired_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    deleted_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_deleted_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """现行制品表以摘要和存储实例保留内容身份，存在标记用于区分未保存内联内容和空内容。"""

        db_table = "veriq_artifacts"


class ArtifactDeletionRow(WorkspaceMetricRow):
    """制品删除记录随工作区、摘要和存储实例定位目标，完成时刻用于区分待处理与已执行删除。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=16)
    storage_incarnation: models.CharField[str, str] = models.CharField(max_length=36)
    has_storage_incarnation: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    has_deleted_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    deleted_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """删除队列复用制品的物理存储身份字段，已删除状态通过时刻及其存在标志表达处理结果。"""

        db_table = "veriq_artifact_deletions"


class ArtifactPublicationRow(WorkspaceMetricRow):
    """发布记录保存工作区、内容摘要和存储后端，并区分在线尝试上传与离线导入上传的来源编号。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=16)
    upload_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_upload_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    offline_upload_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_offline_upload_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    state: models.CharField[str, str] = models.CharField(max_length=16)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """发布状态沿用现行物理行，在线和离线来源分别映射并各自记录对应上传编号的存在标志。"""

        db_table = "veriq_artifact_publications"
