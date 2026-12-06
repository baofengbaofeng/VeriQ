"""Map the current device, workspace binding, explicit grant, and credential physical tables; device.

Workspace relations use existing business IDs.
"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME


class RuntimeRow(AttributedRow):
    """The device directory preserves location, trust, and capabilities; employee.

    Service account ownership are represented by presence flags for authorization queries.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    location: models.CharField[str, str] = models.CharField(max_length=24)
    trust_status: models.CharField[str, str] = models.CharField(max_length=24)
    owner_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_user_id: models.BooleanField[bool, bool] = models.BooleanField()
    owner_service_account_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_service_account_id: models.BooleanField[bool, bool] = models.BooleanField()
    capabilities = models.JSONField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    last_seen_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_last_seen_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The device's unique business ID is the shared identifier for workspace bindings, credentials.

        Enrollment results; the database keeps an independent auto-increment primary key.
        """

        db_table = "veriq_runtimes"


class RuntimeBindingRow(AttributedRow):
    """Store authorization bindings by device and workspace business IDs, distinguishing sharing, management.

    Credential delivery, and whether the current binding is active.
    """

    runtime: models.ForeignKey[RuntimeRow, RuntimeRow] = models.ForeignKey(
        RuntimeRow,
        to_field="business_id",
        db_column="runtime_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    runtime_id: str
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    shared_with_workspace: models.BooleanField[bool, bool] = models.BooleanField()
    allow_credential_delivery: models.BooleanField[bool, bool] = models.BooleanField()
    active: models.BooleanField[bool, bool] = models.BooleanField()
    can_manage: bool
    has_grant: bool

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The binding row associates the device business ID with the device directory.

        The explicit delivery permission reuses the original column and is stored separately from general sharing
        permission.
        """

        db_table = "veriq_runtime_bindings"


class RuntimeGrantRow(AttributedRow):
    """Save the employee's explicit grant for a device within a workspace.

    The device directory confirms whether the grant matches by workspace, device, and employee identifiers.
    """

    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Device grant physical rows use the device, workspace, and employee business identifiers.

        Map separately from general workspace member roles.
        """

        db_table = "veriq_runtime_grants"


class RuntimeEnrollmentRow(AttributedRow):
    """Device enrollment rows store the approval code and polling credential digests separately.

    Use presence flags to record approved devices and the optional last-poll time.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_code_hash: models.CharField[str, str] = models.CharField(max_length=64)
    device_code_hash: models.CharField[str, str] = models.CharField(max_length=64)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    capabilities = models.JSONField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_runtime_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    last_polled_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_last_polled_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    consumed: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The enrollment physical table distinguishes the approval code digest from the machine polling digest.

        Associates the device ID after approval, and finally preserves consumption and expiration state.
        """

        db_table = "veriq_runtime_enrollments"


class RuntimeTokenRow(AttributedRow):
    """Device tokens bind a workspace and device, storing the digest, expiration, and revocation state.

    Support replay via rotation requests and successor digests.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    rotation_request_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_rotation_request_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    successor_hash: models.CharField[str, str] = models.CharField(max_length=64, default="")
    has_successor_hash: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Token generations reuse the current credential physical table.

        After rotation the previous generation is kept to verify the same request and prevent a revoked credential from
        continuing to access.
        """

        db_table = "veriq_runtime_tokens"
