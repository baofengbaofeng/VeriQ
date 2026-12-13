"""Map the current physical tables created by Django installation migrations."""

from __future__ import annotations

from datetime import datetime

from django.db import models
from django.db.models.functions import Now

from srv.persistence.optional_values import ABSENT_TIME
from srv.persistence.attachment_storage import OriginalAttachmentRow
from srv.core.models import AttributedRow, WorkspaceMetricRow


class RequirementDocumentRow(AttributedRow):
    """Map one immutable revision of material imported to a workspace."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    key: models.CharField[str, str] = models.CharField(max_length=200)
    title: models.CharField[str, str] = models.CharField(max_length=200, default="")
    attachment_count: int
    linked_case_count: int
    revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()
    source_name: models.CharField[str, str] = models.CharField(max_length=200)
    source_format: models.CharField[str, str] = models.CharField(max_length=16)
    content_hash: models.CharField[str, str] = models.CharField(max_length=100)
    source_fragments = models.JSONField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Use the physical table created in the second release migration."""

        db_table = "veriq_requirement_documents"


class RequirementParsingRow(AttributedRow):
    """Track the worker lease and editable text for one immutable requirement revision."""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    document: models.ForeignKey[RequirementDocumentRow, RequirementDocumentRow] = models.ForeignKey(
        RequirementDocumentRow,
        to_field="business_id",
        db_column="document_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    document_id: str
    state: models.CharField[str, str] = models.CharField(max_length=16)
    parse_cycle: models.PositiveIntegerField[int, int] = models.PositiveIntegerField(default=1)
    attempt_count: models.PositiveIntegerField[int, int] = models.PositiveIntegerField(default=0)
    lease_token: models.CharField[str, str] = models.CharField(max_length=45, default="")
    lease_until: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    error_code: models.CharField[str, str] = models.CharField(max_length=100, default="")
    automatic_text: models.TextField[str, str] = models.TextField(default="")
    manual_text: models.TextField[str, str] = models.TextField(default="")
    edit_revision: models.PositiveIntegerField[int, int] = models.PositiveIntegerField(default=0)
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Use the existing veriq_requirement_parsing table."""

        db_table = "veriq_requirement_parsing"


class RequirementCaseLinkRow(AttributedRow):
    """Keep the selection of a published case at one exact requirement location."""

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=45)
    document: models.ForeignKey[RequirementDocumentRow, RequirementDocumentRow] = models.ForeignKey(
        RequirementDocumentRow,
        to_field="business_id",
        db_column="document_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    document_id: str
    case_version: models.ForeignKey[ResourceVersionRow, ResourceVersionRow] = models.ForeignKey(
        "ResourceVersionRow",
        to_field="business_id",
        db_column="case_version_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    case_version_id: str
    source_location: models.CharField[str, str] = models.CharField(max_length=255)
    expectation_hash: models.CharField[str, str] = models.CharField(max_length=100)
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The MySQL migration binds the document and case through composite workspace foreign keys."""

        db_table = "veriq_requirement_case_links"


class ResourceRow(AttributedRow):
    """The resource catalog distinguishes logical resources by workspace, kind, and business key.

    It keeps the current version pointer and the digest of idempotent creation requests.
    """

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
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

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The resource catalog's unique business ID provides the shared version, draft, and validation reference.

        Latest-version state updates with the catalog row.
        """

        db_table = "veriq_resources"


class ResourceVersionRow(AttributedRow):
    """Published versions store workspace, parent resource, and frozen document.

    Together with the draft revision, validation receipt, and compilation engine they form a
    traceable source.
    """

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

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """Versions use the resource business ID for the ORM relation.

        The existing physical table keeps the version number, validation receipt, and publisher.
        """

        db_table = "veriq_resource_versions"


class ResourceDraftRow(AttributedRow):
    """Drafts store the current revision, editable document, and editing employee by workspace and parent resource.

    Published versions use a separate frozen projection.
    """

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    document_json = models.JSONField()
    last_editor_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The draft table locates the current working copy by workspace and resource business ID.

        Edit updates use the current revision column to coordinate concurrent writes.
        """

        db_table = "veriq_resource_drafts"


class ResourceDependencyRow(AttributedRow):
    """Record dependency edges between published versions in the same workspace.

    Source and target each use the exact version business ID, supporting frozen dependency replay.
    """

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

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(AttributedRow.Meta):  # pylint: disable=too-few-public-methods
        """The dependency table maps source and target relations on the same version table.

        Workspace consistency and physical foreign keys are defined by current migrations.
        """

        db_table = "veriq_resource_dependencies"


class ValidationReceiptRow(WorkspaceMetricRow):
    """Restore the presence of source columns; public logical IDs still use business UUIDs."""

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

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(WorkspaceMetricRow.Meta):  # pylint: disable=too-few-public-methods
        """Map the validation receipt to the existing physical row of a unique job.

        Optional device, attempt, and server compilation sources use presence flags.
        """

        db_table = "veriq_validation_receipts"

    @property
    def runtime_id(self) -> str | None:
        """Restore the business ID of the device validation source.

        Validation receipts use independent presence flags to distinguish device execution from
        stored values of other sources.
        """
        return self.runtime_id_value if self.has_runtime_id else None

    @property
    def attempt_id(self) -> str | None:
        """Read the concrete attempt ID that produced the validation receipt according to presence flags.

        Publish rechecks can then link the frozen revision to the actual validation fact.
        """
        return self.attempt_id_value if self.has_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        """Recover the optional server compilation ID from the receipt.

        Publish rechecks use it to trace the compilation record and the digest-verified compilation
        artifact.
        """
        return self.server_compilation_id_value if self.has_server_compilation_id else None


class RequirementAttachmentRow(OriginalAttachmentRow):
    """Original file for one immutable document."""

    document: models.ForeignKey[RequirementDocumentRow, RequirementDocumentRow] = models.ForeignKey(
        RequirementDocumentRow, db_column="document_id", on_delete=models.DO_NOTHING
    )

    # pylint: disable-next=too-few-public-methods
    class Meta(OriginalAttachmentRow.Meta):
        """Use the existing veriq_requirement_attachments table."""

        db_table = "veriq_requirement_attachments"
