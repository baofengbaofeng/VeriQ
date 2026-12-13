"""Map the current Agent private session, turn, task, receipt, and model-selection tables.

Workspace and employee business identities are preserved.
"""

from __future__ import annotations

from datetime import datetime

from django.db import models

from srv.persistence.attachment_storage import OriginalAttachmentRow
from srv.core.models import AttributedRow, PublishedRow
from srv.persistence.optional_values import ABSENT_TIME


class AgentSessionRow(AttributedRow):
    """Agent sessions are scoped by both workspace and employee.

    The session title, manual lock state, and archive flag are kept for history reads.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    title: models.CharField[str, str] = models.CharField(max_length=160)
    title_locked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    archived: models.BooleanField[bool, bool] = models.BooleanField()

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The session table exposes a unique business ID for turn relations.

        Callers must also check both the owning employee and workspace to read private history.
        """

        db_table = "veriq_agent_sessions"


class AgentTurnRow(PublishedRow):
    """Notifications and form receipts use this lightweight turn projection.

    They check session ownership, settlement state, and the workspace capability identifier frozen
    onto the turn.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session: models.ForeignKey[AgentSessionRow, AgentSessionRow] = models.ForeignKey(
        AgentSessionRow,
        to_field="business_id",
        db_column="session_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    status: models.CharField[str, str] = models.CharField(max_length=16)
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(PublishedRow.Meta):  # pylint: disable=too-few-public-methods
        """Turn authorization queries and history projection share the original physical rows.

        Private ownership of notifications and form receipts is recovered through the session
        business ID.
        """

        db_table = "veriq_agent_turns"


class AgentHistoryTurnRow(AttributedRow):
    """History turns store messages, replies, proposals, and receipts.

    They keep presence flags for model attempts, provider revisions, and related runs.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_revision: models.IntegerField[int, int] = models.IntegerField()
    has_provider_revision: models.BooleanField[bool, bool] = models.BooleanField()
    related_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_related_run_id: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    text: models.TextField[str, str] = models.TextField()
    status: models.CharField[str, str] = models.CharField(max_length=16)
    reply: models.TextField[str | None, str | None] = models.TextField(null=True)
    error_code: models.CharField[str, str] = models.CharField(max_length=80)
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField()
    proposal = models.JSONField(null=True)
    receipt = models.JSONField(null=True)
    reasoning_summary: models.TextField[str | None, str | None] = models.TextField(null=True)
    steps = models.JSONField(null=True)
    attachments = models.JSONField(null=True)
    attachment_fingerprint: models.CharField[str, str] = models.CharField(max_length=64)
    has_attachment_fingerprint: models.BooleanField[bool, bool] = models.BooleanField()
    delegation_mode: models.CharField[str, str] = models.CharField(max_length=8)
    has_delegation_mode: models.BooleanField[bool, bool] = models.BooleanField()
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)
    has_workspace_capability: models.BooleanField[bool, bool] = models.BooleanField()

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """History projection and lightweight turns reuse the physical table.

        Stored summaries and correlation data are governed jointly by session authorization and
        receipt policy.
        """

        db_table = "veriq_agent_turns"


class AgentTaskRow(AttributedRow):
    """Background tasks resume processing via private session, related run, and request ID.

    They record the analysis request, attempt ID, and next check time.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=48)
    mode: models.CharField[str, str] = models.CharField(max_length=6)
    state: models.CharField[str, str] = models.CharField(max_length=12)
    error_code_value: models.CharField[str, str] = models.CharField(
        db_column="error_code", max_length=80
    )
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_requested: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_analysis_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis = models.JSONField(null=True)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    next_check_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_next_check_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The task mapping reuses private session and run business IDs.

        Pending analysis tasks resume background processing by state and check time.
        """

        db_table = "veriq_agent_tasks"

    @property
    def error_code(self) -> str | None:
        """Recover the private task's error code via its presence flag.

        Lists and background resumption can distinguish not-yet-recorded errors from recorded
        failure reasons.
        """
        return self.error_code_value if self.has_error_code else None


class FormReceiptRow(AttributedRow):
    """Store the fixed action and target ID confirmed for a turn.

    The optional revision lets receipt replay still point at the version actually completed at the
    time.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    turn_id: models.CharField[str, str] = models.CharField(max_length=36)
    action: models.CharField[str, str] = models.CharField(max_length=64)
    target_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_revision: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """A receipt links the settled operation by turn business ID.

        The persisted target and revision serve idempotent replay and history projection reads for
        the original session.
        """

        db_table = "veriq_agent_form_receipts"


class AgentSettingsRow(AttributedRow):
    """Store the workspace default model and independent Agent-dedicated model selection.

    Presence flags distinguish explicit configuration from default selection.
    """

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    default_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_default_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    agent_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_agent_provider_id: models.BooleanField[bool, bool] = models.BooleanField()

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Each workspace settings row maps both provider IDs independently.

        Current authorization and provider availability are still verified by the model domain.
        """

        db_table = "veriq_agent_settings"


class AgentAttachmentRow(OriginalAttachmentRow):
    """Retain the original uploaded file for one immutable Agent turn."""

    turn: models.ForeignKey[AgentHistoryTurnRow, AgentHistoryTurnRow] = models.ForeignKey(
        AgentHistoryTurnRow, db_column="turn_id", on_delete=models.DO_NOTHING
    )
    position: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()

    # pylint: disable-next=too-few-public-methods
    class Meta(OriginalAttachmentRow.Meta):
        """Use the existing veriq_agent_attachments table."""

        db_table = "veriq_agent_attachments"
