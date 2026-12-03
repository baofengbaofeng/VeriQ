"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME
from srv.workspaces.models import WorkspaceRow


class NotificationEventRow(AttributedRow):
    """工作区通知事件按业务编号记录一种领域变更，保留事件类别、来源对象、发生时间与限定载荷。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace: models.ForeignKey[WorkspaceRow, WorkspaceRow] = models.ForeignKey(
        WorkspaceRow,
        to_field="business_id",
        db_column="workspace_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    workspace_id: str
    kind: models.CharField[str, str] = models.CharField(max_length=32)
    subject_id: models.CharField[str, str] = models.CharField(max_length=36)
    occurred_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    payload = models.JSONField()

    class Meta(AttributedRow.Meta):
        """事件的工作区关联使用工作区业务编号，收件投影引用本表事件编号并使用当前工作区策略。"""

        db_table = "veriq_notification_events"


class NotificationRow(AttributedRow):
    """将事件投影给指定员工，记录投递时刻与可选序号，并区分已读、被抑制及尚未投递等状态。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    event: models.ForeignKey[NotificationEventRow, NotificationEventRow] = models.ForeignKey(
        NotificationEventRow,
        to_field="business_id",
        db_column="event_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    event_id: str
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_sequence: models.BooleanField[bool, bool] = models.BooleanField()
    deliver_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    read_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_read_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    suppressed_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_suppressed_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        """收件记录按原事件业务编号保留来源，个人序号及读取状态独立于工作区事件的全局记录。"""

        db_table = "veriq_notifications"


class InboxRow(AttributedRow):
    """按员工保存唯一收件箱状态，以当前投递序号和修订为通知列表、增量投递与客户端同步提供水位。"""

    user_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()

    class Meta(AttributedRow.Meta):
        """收件箱状态按员工业务编号定位单行，通知交付更新序号与修订时无需改写共享事件内容。"""

        db_table = "veriq_notification_inbox_states"
