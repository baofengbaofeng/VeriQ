"""Map the current physical tables created by the Django installation migration."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME
from srv.workspaces.models import WorkspaceRow


class NotificationEventRow(AttributedRow):
    """Workspace notification events record one domain change by business ID, preserving the event category.

    Source object, occurrence time, and limited payload.
    """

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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Event workspace relations use the workspace business ID.

        Recipient projections reference this table's event ID and use the current workspace policy.
        """

        db_table = "veriq_notification_events"


class NotificationRow(AttributedRow):
    """Project an event to a specified employee, record delivery time and optional sequence, and distinguish read.

    Suppressed, and not-yet-delivered states.
    """

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Recipient records preserve the source by the original event business ID; personal sequence.

        Read state are independent of the workspace event's global record.
        """

        db_table = "veriq_notifications"


class InboxRow(AttributedRow):
    """Save unique inbox state per employee, providing the watermark for notification lists, incremental delivery.

    Client sync via the current delivery sequence and revision.
    """

    user_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Inbox state is located as a single row by employee business ID; notification delivery updates the sequence.

        Revision without rewriting shared event content.
        """

        db_table = "veriq_notification_inbox_states"
