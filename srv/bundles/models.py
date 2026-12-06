"""Map the current bundle tables and saved historical read records."""

from __future__ import annotations

from datetime import datetime

from django.db import models

from srv.core.models import WorkspaceMetricRow


class BundleRow(WorkspaceMetricRow):
    """Read a historical bundle's workspace, draft flag, and validation status, preserving archive and manifest digests.

    The frozen snapshot source.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    manifest_hash: models.CharField[str, str] = models.CharField(max_length=64)
    archive_hash: models.CharField[str, str] = models.CharField(max_length=64)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    contains_draft: models.BooleanField[bool, bool] = models.BooleanField()
    validation_status: models.CharField[str, str] = models.CharField(max_length=20)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Bind the historical bundle projection to the current physical table.

        Reading history by workspace reuses the original business ID and creation time.
        """

        db_table = "veriq_bundles"


class BundleExportRow(WorkspaceMetricRow):
    """Preserve the operation state of historical exports and the references needed to protect archives.

    Frozen digests.
    """

    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_bundle_id: models.BooleanField[bool, bool] = models.BooleanField()
    state: models.CharField[str, str] = models.CharField(max_length=16)
    authority = models.JSONField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Read archive retention conditions from current export facts."""

        db_table = "veriq_bundle_exports"
