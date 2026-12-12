"""Map the current physical tables created by Django installation migrations."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import AttributedRow, WorkspaceMetricRow


class AiProviderRow(AttributedRow):
    """Model provider configuration is stored by workspace and revision.

    Encrypted material records the key version, and the public key field indicates whether a key is
    configured.
    """

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.IntegerField[int, int] = models.IntegerField()
    config = models.JSONField()
    public_base_url: models.TextField[str, str] = models.TextField()
    has_public_base_url: models.BooleanField[bool, bool] = models.BooleanField()
    enabled: models.BooleanField[bool, bool] = models.BooleanField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    key_version: models.CharField[str, str] = models.CharField(max_length=36)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    key_configured: bool

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The provider physical table keeps encrypted columns and configuration revisions.

        Historical generations read their workspace through the stable provider business ID.
        """

        db_table = "veriq_ai_providers"


class AiGenerationRow(WorkspaceMetricRow):
    """Generation records keep the provider, initiator, and request hash to support idempotency.

    Reserved amounts and known actual costs are recorded by budget month.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    actor_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    month: models.CharField[str, str] = models.CharField(max_length=7)
    status: models.CharField[str, str] = models.CharField(max_length=20)
    purpose: models.CharField[str, str] = models.CharField(max_length=24)
    reserved_micros: models.BigIntegerField[int, int] = models.BigIntegerField()
    cost_micros: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_cost_micros: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    data = models.JSONField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """The actual-cost presence flag maps the physical billing record.

        Aggregation limits visible budget data through the related provider workspace.
        """

        db_table = "veriq_ai_generations"
