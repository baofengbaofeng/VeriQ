"""员工目录、密码投影、会话和授权使用现行物理表，工作区成员通过稳定员工业务编号关联账户。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import PublishedRow


class EmployeeRow(PublishedRow):
    """员工目录使用稳定业务编号关联工作区成员，并保留停用状态、系统管理员标志及 OAuth 撤权时间。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    display_name: models.CharField[str, str] = models.CharField(max_length=160)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    system_admin: models.BooleanField[bool, bool] = models.BooleanField()
    has_oauth_revoked_before: models.BooleanField[bool, bool] = models.BooleanField()
    oauth_revoked_before: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    member_role: str | None
    member_status: str | None

    class Meta(PublishedRow.Meta):
        """将员工目录与密码操作分别登记到员工表，目录投影依靠唯一业务编号作为成员关系的目标。"""

        db_table = "veriq_users"


class EmployeePasswordRow(PublishedRow):
    """员工登录和重置密码经此投影读取或更新散列，沿用员工业务编号、停用状态及创建与更新主体。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    display_name: models.CharField[str, str] = models.CharField(max_length=160)
    password_hash: models.CharField[str, str] = models.CharField(max_length=255)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    system_admin: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """将密码操作映射到现有员工表，与目录共用物理行并由账号用例限制密码散列的访问范围。"""

        db_table = "veriq_users"


class SessionRow(PublishedRow):
    """员工浏览器会话保存令牌摘要和到期时刻，浏览器、操作系统及活跃时间分别以存在标志恢复。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    browser: models.CharField[str, str] = models.CharField(max_length=16)
    has_browser: models.BooleanField[bool, bool] = models.BooleanField()
    browser_version: models.CharField[str, str] = models.CharField(max_length=32)
    has_browser_version: models.BooleanField[bool, bool] = models.BooleanField()
    operating_system: models.CharField[str, str] = models.CharField(max_length=16)
    has_operating_system: models.BooleanField[bool, bool] = models.BooleanField()
    operating_system_version: models.CharField[str, str] = models.CharField(max_length=32)
    has_operating_system_version: models.BooleanField[bool, bool] = models.BooleanField()
    has_last_active_at: models.BooleanField[bool, bool] = models.BooleanField()
    last_active_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """将浏览器会话映射到员工会话表，员工归属由现行用户业务编号确定，数据库维护已发布关系。"""

        db_table = "veriq_user_sessions"


class GrantRow(PublishedRow):
    """OAuth 授权以授权键绑定原员工和浏览器会话，保留认证时间、到期时间与显式撤销状态。"""

    key: models.CharField[str, str] = models.CharField(max_length=64)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    authenticated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """将 OAuth 授权键及会话关系映射到现行授权表，登录和撤销操作可按相同身份检索授权。"""

        db_table = "veriq_oauth_grants"


class ResetTokenRow(PublishedRow):
    """密码重置记录以员工编号关联签发结果，保存令牌摘要、有效期、可选签发时刻及单次消费状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    issued_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    has_issued_at: models.BooleanField[bool, bool] = models.BooleanField()
    consumed: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """将员工重置令牌映射到现有员工令牌表，由密码流程按关联账号、摘要与消费状态核对凭据。"""

        db_table = "veriq_user_tokens"
