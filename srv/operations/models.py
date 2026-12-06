"""Map the current physical tables created by the Django installation migration."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, PublishedRow


class InstallationRow(PublishedRow):
    """The installation singleton records initialization state, the one-time setup secret digest.

    File volume identity, providing a fixed lock row for installation-level transactions.
    """

    singleton_key: models.IntegerField[int, int] = models.IntegerField()
    initialized: models.BooleanField[bool, bool] = models.BooleanField()
    setup_secret_hash: models.CharField[str, str] = models.CharField(max_length=64)
    has_setup_secret_hash: models.BooleanField[bool, bool] = models.BooleanField()
    file_volume_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_file_volume_id: models.BooleanField[bool, bool] = models.BooleanField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map installation state by the current singleton key, so cross-node writes such as accounts, credentials.

        Workspaces can coordinate through the same physical row.
        """

        db_table = "veriq_installation"


class AuditRow(AttributedRow):
    """Persist the operation name, verified subject, and optional target and workspace.

    Presence flags distinguish missing values from valid source version identifiers.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    actor_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_actor_id: models.BooleanField[bool, bool] = models.BooleanField()
    target_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_target_id: models.BooleanField[bool, bool] = models.BooleanField()
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_workspace_id: models.BooleanField[bool, bool] = models.BooleanField()
    action: models.CharField[str, str] = models.CharField(max_length=80)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    source_version_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_source_version_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The operation audit maps the current fact table; workspace visibility filters by business scope.

        Installation-level audits may keep a no-workspace marker.
        """

        db_table = "veriq_audit_logs"
