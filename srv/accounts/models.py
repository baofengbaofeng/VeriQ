"""The employee directory, password projection, sessions, and grants use current physical tables.

Workspace members link to accounts through the stable employee business ID.
"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, PublishedRow


class EmployeeRow(PublishedRow):
    """The employee directory links workspace members through a stable business ID.

    It keeps the disabled state, system-administrator flag, and OAuth revocation time.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    display_name: models.CharField[str, str] = models.CharField(max_length=160)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    system_admin: models.BooleanField[bool, bool] = models.BooleanField()
    has_oauth_revoked_before: models.BooleanField[bool, bool] = models.BooleanField()
    oauth_revoked_before: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    member_role: str | None
    member_status: str | None

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Register employee directory and password operations separately against the employee table.

        The directory projection relies on the unique business ID as the membership target.
        """

        db_table = "veriq_users"


class UserPreferencesRow(AttributedRow):
    """One private document per employee, backed by the migration's physical foreign key."""

    user_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    preferences = models.JSONField()

    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Use the existing veriq_user_preferences table."""

        db_table = "veriq_user_preferences"


class EmployeePasswordRow(PublishedRow):
    """Employee login and password reset read or update the hash through this projection.

    It reuses the business ID, disabled state, and creation/update subjects.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    display_name: models.CharField[str, str] = models.CharField(max_length=160)
    password_hash: models.CharField[str, str] = models.CharField(max_length=255)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    system_admin: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map password operations to the existing employee table.

        Physical rows are shared with the directory, while account use cases limit password hash
        access.
        """

        db_table = "veriq_users"


class SessionRow(PublishedRow):
    """Employee browser sessions store the token digest and expiry.

    Browser, operating system, and activity time are each recovered via presence flags.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    browser: models.CharField[str, str] = models.CharField(max_length=16)
    has_browser: models.BooleanField[bool, bool] = models.BooleanField()
    browser_version: models.CharField[str, str] = models.CharField(max_length=32)
    has_browser_version: models.BooleanField[bool, bool] = models.BooleanField()
    operating_system: models.CharField[str, str] = models.CharField(max_length=16)
    has_operating_system: models.BooleanField[bool, bool] = models.BooleanField()
    operating_system_version: models.CharField[str, str] = models.CharField(max_length=32)
    has_operating_system_version: models.BooleanField[bool, bool] = models.BooleanField()
    has_last_active_at: models.BooleanField[bool, bool] = models.BooleanField()
    last_active_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map browser sessions to the employee session table.

        Employee ownership is determined by the current user business ID, and the database maintains
        the published relations.
        """

        db_table = "veriq_user_sessions"


class GrantRow(PublishedRow):
    """OAuth grants bind the original employee and browser session through the grant key.

    They keep the authentication time, expiry, and explicit revocation state.
    """

    key: models.CharField[str, str] = models.CharField(max_length=64)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    authenticated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map OAuth grant keys and session relations to the current grant table.

        Login and revocation operations can find grants by the same identity.
        """

        db_table = "veriq_oauth_grants"


class ResetTokenRow(PublishedRow):
    """Password reset records link issuance results by employee ID.

    They store the token digest, expiry, optional issuance time, and single-use consumption state.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    issued_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    has_issued_at: models.BooleanField[bool, bool] = models.BooleanField()
    consumed: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """Map employee reset tokens to the existing employee token table.

        The password flow checks credentials by linked account, digest, and consumption state.
        """

        db_table = "veriq_user_tokens"
