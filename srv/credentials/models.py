"""Map the current physical tables created by the Django installation migration."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow


class SecretReferenceRow(AttributedRow):
    """Save a stable credential reference key within a workspace; the reference is separate from the encrypted version.

    Callers can locate the logical name within the current scope.
    """

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Credential references map long-lived name directories by workspace and key; ciphertext.

        Version revocation state are saved in the credential version table.
        """

        db_table = "veriq_secret_refs"


class CredentialVersionRow(AttributedRow):
    """A precise credential version preserves the workspace, logical reference, encrypted material.

    Allowed identity IDs, and a frozen version can be revoked individually.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    secret_ref: models.CharField[str, str] = models.CharField(max_length=160)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    allowed_identity_ids = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The credential version table distinguishes ciphertext by workspace and reference.

        The business version ID is used for exact matching of frozen identities and device delivery.
        """

        db_table = "veriq_secret_versions"


class AuthAdapterRow(AttributedRow):
    """An auth adapter configuration version stores the workspace, content digest, and revocation state.

    Frozen input can check by version whether the configuration is still usable.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    content_hash: models.CharField[str, str] = models.CharField(max_length=64)
    configuration = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Auth adapter configuration maps to the version table; existing business IDs stay stable.

        The content digest identifies the same frozen configuration.
        """

        db_table = "veriq_auth_adapter_versions"
