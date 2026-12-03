"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, WorkspaceMetricRow


class ResourceRow(AttributedRow):
    """资源目录按工作区、类型和业务键区分逻辑资源，保留当前版本指针与幂等创建请求的摘要。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    status: models.CharField[str, str] = models.CharField(max_length=24)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    kind: models.CharField[str, str] = models.CharField(max_length=24)
    latest_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_latest_version_id: models.BooleanField[bool, bool] = models.BooleanField()
    creation_request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    has_creation_request_hash: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        """资源目录的唯一业务编号提供版本、草稿与校验的共享引用，最新版本状态随目录行更新。"""

        db_table = "veriq_resources"


class ResourceVersionRow(AttributedRow):
    """发布版本保存工作区、父资源和冻结文档，连同草稿修订、校验回执与编译引擎组成可追溯来源。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource: models.ForeignKey[ResourceRow, ResourceRow] = models.ForeignKey(
        ResourceRow,
        to_field="business_id",
        db_column="resource_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    resource_id: str
    kind: models.CharField[str, str] = models.CharField(max_length=24)
    version_no: models.IntegerField[int, int] = models.IntegerField()
    draft_revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    receipt_id: models.CharField[str, str] = models.CharField(max_length=36)
    source_hash: models.CharField[str, str] = models.CharField(max_length=64)
    engine_version: models.CharField[str, str] = models.CharField(max_length=80)
    published_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    published_by: models.CharField[str, str] = models.CharField(max_length=36)
    document_json = models.JSONField()

    class Meta(AttributedRow.Meta):
        """版本使用资源业务编号建立 ORM 关联，由既有物理表保留版本号、校验回执与发布者。"""

        db_table = "veriq_resource_versions"


class ResourceDraftRow(AttributedRow):
    """草稿按工作区与父资源标识保存当前修订、可编辑文档及编辑员工，发布版本使用独立冻结投影。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    document_json = models.JSONField()
    last_editor_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """草稿表按工作区和资源业务编号定位当前工作副本，编辑更新使用现行修订列协调并发写入。"""

        db_table = "veriq_resource_drafts"


class ResourceDependencyRow(AttributedRow):
    """记录同工作区发布版本之间的依赖边，源与目标各使用准确的版本业务编号，便于冻结依赖重放。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    version: models.ForeignKey[ResourceVersionRow, ResourceVersionRow] = models.ForeignKey(
        ResourceVersionRow,
        to_field="business_id",
        db_column="version_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
        related_name="+",
    )
    version_id: str
    dependency_version: models.ForeignKey[ResourceVersionRow, ResourceVersionRow] = (
        models.ForeignKey(
            ResourceVersionRow,
            to_field="business_id",
            db_column="dependency_version_id",
            db_constraint=False,
            on_delete=models.DO_NOTHING,
            related_name="+",
        )
    )
    dependency_version_id: str

    class Meta(AttributedRow.Meta):
        """依赖表映射同一版本表上的源端与目标端关联，工作区一致性及物理外键由现行迁移定义。"""

        db_table = "veriq_resource_dependencies"


class ValidationReceiptRow(WorkspaceMetricRow):
    """恢复来源列的存在性，公开逻辑编号仍以业务 UUID 为准。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource_id: models.CharField[str, str] = models.CharField(max_length=36)
    job_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    source_hash: models.CharField[str, str] = models.CharField(max_length=64)
    engine_version: models.CharField[str, str] = models.CharField(max_length=80)
    compiled_bundle_sha256: models.CharField[str, str] = models.CharField(max_length=64)
    compiler_trust: models.CharField[str, str] = models.CharField(max_length=24)
    validated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    runtime_id_value: models.CharField[str, str] = models.CharField(
        db_column="runtime_id", max_length=36
    )
    has_runtime_id: models.BooleanField[bool, bool] = models.BooleanField()
    attempt_id_value: models.CharField[str, str] = models.CharField(
        db_column="attempt_id", max_length=36
    )
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField()
    server_compilation_id_value: models.CharField[str, str] = models.CharField(
        db_column="server_compilation_id", max_length=36
    )
    has_server_compilation_id: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(WorkspaceMetricRow.Meta):
        """将校验回执映射到唯一作业的既有物理行，可选设备、尝试和服务端编译来源沿用存在标志。"""

        db_table = "veriq_validation_receipts"

    @property
    def runtime_id(self) -> str | None:
        """恢复设备校验来源的业务编号，校验回执以独立存在标志区分设备执行和其他来源的存储值。"""
        return self.runtime_id_value if self.has_runtime_id else None

    @property
    def attempt_id(self) -> str | None:
        """按存在标志读出生成校验回执的具体尝试编号，发布复核可据此关联冻结修订与实际校验事实。"""
        return self.attempt_id_value if self.has_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        """从回执恢复可选服务端编译编号，发布复核可用此编号追溯编译记录和经过摘要核验的编译产物。"""
        return self.server_compilation_id_value if self.has_server_compilation_id else None
