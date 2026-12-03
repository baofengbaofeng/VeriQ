"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow


class SecretReferenceRow(AttributedRow):
    """保存工作区内稳定的凭据引用键，引用与加密版本分开，调用方可用当前作用域定位该逻辑名称。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """凭据引用按工作区和键映射长期存在的名称目录，密文及版本撤销状态由凭据版本表保存。"""

        db_table = "veriq_secret_refs"


class CredentialVersionRow(AttributedRow):
    """凭据精确版本保留工作区、逻辑引用、加密材料与允许的身份编号，可单独撤销已冻结版本。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    secret_ref: models.CharField[str, str] = models.CharField(max_length=160)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    allowed_identity_ids = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """凭据版本表按工作区与引用区分密文，业务版本编号用于冻结身份和设备投递的精确匹配。"""

        db_table = "veriq_secret_versions"


class AuthAdapterRow(AttributedRow):
    """认证适配配置版本保存工作区、内容摘要与撤销状态，冻结输入可按版本检查配置是否仍可用。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    content_hash: models.CharField[str, str] = models.CharField(max_length=64)
    configuration = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """认证适配配置映射到版本表，既有业务编号保持稳定，内容摘要用于识别同一份冻结配置。"""

        db_table = "veriq_auth_adapter_versions"
