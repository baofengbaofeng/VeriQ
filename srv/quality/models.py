"""Map the physical manual execution, observation, defect, and run log tables."""

from __future__ import annotations

from datetime import datetime

from django.db import models
from django.db.models.functions import Now

from srv.core.models import AttributedRow
from srv.persistence.attachment_storage import OriginalAttachmentRow
from srv.persistence.optional_values import ABSENT_TIME


class EvidenceConnectionRow(AttributedRow):
    """Bind a workspace connection to its versioned, write-only integration credential."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    name: models.CharField[str, str] = models.CharField(max_length=200)
    kind: models.CharField[str, str] = models.CharField(max_length=16)
    enabled: models.BooleanField[bool, bool] = models.BooleanField(default=True)
    revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField(default=1)
    configuration = models.JSONField()
    credential_version: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    key_id: models.CharField[str | None, str | None] = models.CharField(max_length=100, null=True)
    nonce: models.BinaryField[bytes | None, bytes | memoryview | None] = models.BinaryField(
        null=True
    )
    ciphertext: models.BinaryField[bytes | None, bytes | memoryview | None] = models.BinaryField(
        null=True
    )
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Map the connection inventory to its migration-owned table."""

        db_table = "veriq_workspace_evidence_connections"


class RunLogPollRow(AttributedRow):
    """Coordinate periodic external reads across service processes using the database clock."""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    run_id: models.CharField[str, str] = models.CharField(max_length=45)
    has_lease: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    lease_token: models.CharField[str, str] = models.CharField(max_length=45, default="")
    lease_until: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    next_due_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Map polling leases to the migration-owned scheduling table."""

        db_table = "veriq_run_log_polls"


class RunSystemLogRow(AttributedRow):
    """Store one redacted log event associated with a specific workspace run."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    run_id: models.CharField[str, str] = models.CharField(max_length=45)
    source_key: models.CharField[str, str] = models.CharField(max_length=100)
    event_hash: models.CharField[str, str] = models.CharField(max_length=64)
    event_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    level: models.CharField[str, str] = models.CharField(max_length=16)
    service: models.CharField[str, str] = models.CharField(max_length=200)
    message: models.TextField[str, str] = models.TextField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Bind to the physically scoped run log table."""

        db_table = "veriq_run_system_logs"


class ManualExecutionRow(AttributedRow):
    """An assigned manual scenario with frozen instructions and an optimistic revision."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    assignee_id: models.CharField[str, str] = models.CharField(max_length=45)
    title: models.CharField[str, str] = models.CharField(max_length=200)
    case_version_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    document_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    retest_of_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    steps_json = models.JSONField()
    state: models.CharField[str, str] = models.CharField(max_length=16)
    revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()
    request_hash: models.CharField[str, str] = models.CharField(max_length=100)
    completed_at: models.DateTimeField[datetime | None, datetime | None] = models.DateTimeField(
        null=True
    )
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Use the installed manual scenario table with scoped physical references."""

        db_table = "veriq_manual_executions"


class ManualStepResultRow(AttributedRow):
    """One observation for a numbered manual execution step."""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    execution_id: models.CharField[str, str] = models.CharField(max_length=45)
    step_number: models.PositiveSmallIntegerField[int, int] = models.PositiveSmallIntegerField()
    outcome: models.CharField[str, str] = models.CharField(max_length=16)
    observation: models.TextField[str, str] = models.TextField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Bind observations to the original scoped manual assignment."""

        db_table = "veriq_manual_step_results"


class TestDefectRow(AttributedRow):
    """Capture a verified failure source and any later retest separately."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    manual_execution_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    case_execution_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    retest_execution_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    retest_case_execution_id: models.CharField[str | None, str | None] = models.CharField(
        max_length=45, null=True
    )
    title: models.CharField[str, str] = models.CharField(max_length=200)
    description: models.TextField[str, str] = models.TextField()
    issue_key: models.CharField[str, str] = models.CharField(max_length=100)
    state: models.CharField[str, str] = models.CharField(max_length=16)
    revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()
    request_hash: models.CharField[str, str] = models.CharField(max_length=100)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Preserve source and retest pointers scoped by physical foreign keys."""

        db_table = "veriq_test_defects"


class DefectAttachmentRow(OriginalAttachmentRow):
    """Original file belonging to exactly one registered defect."""

    defect_id: models.BigIntegerField[int, int] = models.BigIntegerField()

    # pylint: disable-next=too-few-public-methods
    class Meta(OriginalAttachmentRow.Meta):
        """Use the existing veriq_defect_attachments table."""

        db_table = "veriq_defect_attachments"


class DatabaseEvidenceRow(AttributedRow):
    """Keep an immutable sanitized observation and its employee-scoped request identity."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    run_id: models.CharField[str, str] = models.CharField(max_length=45)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=45)
    connection_id: models.CharField[str, str] = models.CharField(max_length=45)
    request_id: models.CharField[str, str] = models.CharField(max_length=45)
    connection_revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()
    request_hash: models.CharField[str, str] = models.CharField(max_length=100)
    result = models.JSONField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Map this model to the evidence table maintained by migrations."""

        db_table = "veriq_database_evidence"
