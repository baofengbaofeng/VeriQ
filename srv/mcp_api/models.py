"""Map the current MCP approval physical table.

Employee, workspace, and frozen payload digests distinguish review, decision, and original
authorization submission.
"""

from __future__ import annotations

from datetime import datetime

from django.db import models

from srv.core.models import AttributedRow
from srv.persistence.optional_values import ABSENT_TIME


class McpReviewRow(AttributedRow):
    """Tool approval binds the initiating employee and workspace.

    The contract version and body digest freeze the pending operation alongside decision and
    application times.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    employee_id: models.CharField[str, str] = models.CharField(max_length=36)
    grant_key: models.CharField[str, str] = models.CharField(max_length=64)
    tool_name: models.CharField[str, str] = models.CharField(max_length=128)
    client_request_id: models.CharField[str, str] = models.CharField(max_length=36)
    input_hash: models.CharField[str, str] = models.CharField(max_length=64)
    operation_name: models.CharField[str, str] = models.CharField(max_length=128)
    contract_version: models.IntegerField[int, int] = models.IntegerField()
    payload_hash: models.CharField[str, str] = models.CharField(max_length=64)
    payload = models.JSONField()
    receipt = models.JSONField(null=True)
    status: models.CharField[str, str] = models.CharField(max_length=20)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    decided_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_decided_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    applied_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_applied_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Map the operation record shared by MCP Web and protocol approvals to one physical table.

        Approvals are looked up by unique business ID.
        """

        db_table = "veriq_mcp_operations"
