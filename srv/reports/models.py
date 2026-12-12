"""Map the current physical tables created by Django installation migrations."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import PublishedRow, WorkspaceMetricRow
from srv.persistence.optional_values import ABSENT_TIME


class OfflineImportRow(PublishedRow):
    """Link historical offline runs to the workspace, signed resource bundle, and server run.

    Client declarations and server verification results are stored separately.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    declared = models.JSONField()
    verified = models.JSONField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """The import business ID links offline attempts.

        The original local run ID and resource bundle source stay in the existing import physical
        table.
        """

        db_table = "veriq_offline_imports"


class OfflineAttemptRow(PublishedRow):
    """Store offline results by import record and local attempt ID.

    Server cases, attempt sequence numbers, and normalized facts and documents are linked.
    """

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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """The offline attempt table keeps local-to-server business ID correspondence.

        Reports can restore attempt history within the corresponding run scope.
        """

        db_table = "veriq_offline_attempts"


class OfflineImportUploadRow(PublishedRow):
    """Offline upload records bind workspace, resource bundle, local run, and attempt.

    Artifact path, digest, size, and upload state are stored.
    """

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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map pending import files to the offline upload physical table.

        The corresponding import is located through workspace, signed resource bundle, and local
        attempt.
        """

        db_table = "veriq_offline_import_uploads"


class AttemptUploadRow(WorkspaceMetricRow):
    """Online uploads link content or staging metadata to the current attempt.

    Size, content digest, and completion and expiry states are stored.
    """

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Map the upload business ID to the attempt staging table.

        Completion state and expiry markers let publishing distinguish usable and to-be-cleaned
        content.
        """

        db_table = "veriq_attempt_uploads"


class ArtifactRow(WorkspaceMetricRow):
    """Artifacts are organized by workspace and content digest.

    Size, media type, and storage instance are stored, clearly separating inline content and
    expired or deleted content.
    """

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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """The current artifact table preserves content identity by digest and storage instance.

        Presence flags distinguish unsaved inline content from empty content.
        """

        db_table = "veriq_artifacts"


class ArtifactDeletionRow(WorkspaceMetricRow):
    """Artifact deletion records locate targets by workspace, digest, and storage instance.

    The completion time distinguishes pending from executed deletion.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=16)
    storage_incarnation: models.CharField[str, str] = models.CharField(max_length=36)
    has_storage_incarnation: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    has_deleted_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    deleted_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """The deletion queue reuses the artifact's physical storage identity fields.

        Deleted state expresses the processing result through the time and its presence flag.
        """

        db_table = "veriq_artifact_deletions"


class ArtifactPublicationRow(WorkspaceMetricRow):
    """Publish records store workspace, content digest, and storage backend.

    The source IDs of online attempt uploads and offline import uploads are distinguished.
    """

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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Publish state reuses the current physical row.

        Online and offline sources map separately, each recording the presence flag of its upload ID.
        """

        db_table = "veriq_artifact_publications"
