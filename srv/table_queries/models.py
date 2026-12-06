"""Map the current physical tables created by the Django installation migration."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow


class TableQueryContextRow(AttributedRow):
    """A temporary-table context belongs to the specified employee and workspace, storing the working-copy revision.

    Quota bytes, and expiration time for checks within the pagination lock.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    kind: models.CharField[str, str] = models.CharField(max_length=24)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    byte_count: models.BigIntegerField[int, int] = models.BigIntegerField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Query contexts associate with temporary data rows by unique business ID; quotas.

        Revisions handle current physical rows through control-plane transactions.
        """

        db_table = "veriq_table_queries"


class TableQueryValueRow(AttributedRow):
    """Temporary data rows are located by query context and business row ID, storing stable order, structured values.

    Text needed for background search.
    """

    query_id: models.CharField[str, str] = models.CharField(max_length=36)
    row_id: models.CharField[str, str] = models.CharField(max_length=160)
    position: models.IntegerField[int, int] = models.IntegerField()
    value = models.JSONField()
    search_text: models.TextField[str, str] = models.TextField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The temporary row physical table uses the context business ID join and position field; counting.

        Paging complete within the working-copy revision lock.
        """

        db_table = "veriq_table_query_rows"
