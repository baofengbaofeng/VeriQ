"""Django ORM 映射现行 MySQL 表，迁移继续由当前数据库发行链管理。"""

from __future__ import annotations

from datetime import datetime
from typing import ClassVar, Self

from django.db import models

from .optional_values import ABSENT_TIME


class PublishedRow(models.Model):
    """采用实际自增物理主键和显式业务标识，禁止 Django 在部署时创建或改写现有表。"""

    id: models.BigAutoField[int, int] = models.BigAutoField(primary_key=True)
    # 注解反映 Django 为具体模型自动生成的管理器，保留各模型的查询返回类型。
    objects: ClassVar[models.Manager[Self]]

    class Meta:
        abstract = True
        managed = False
        app_label = "veriq_control"


class InstallationRow(PublishedRow):
    singleton_key: models.IntegerField[int, int] = models.IntegerField()
    initialized: models.BooleanField[bool, bool] = models.BooleanField()
    setup_secret_hash: models.CharField[str, str] = models.CharField(max_length=64)
    has_setup_secret_hash: models.BooleanField[bool, bool] = models.BooleanField()
    file_volume_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_file_volume_id: models.BooleanField[bool, bool] = models.BooleanField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_installation"


class EmployeeRow(PublishedRow):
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

    class Meta(PublishedRow.Meta):
        db_table = "veriq_users"


class EmployeePasswordRow(PublishedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    display_name: models.CharField[str, str] = models.CharField(max_length=160)
    password_hash: models.CharField[str, str] = models.CharField(max_length=255)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    system_admin: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_users"


class SessionRow(PublishedRow):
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

    class Meta(PublishedRow.Meta):
        db_table = "veriq_user_sessions"


class GrantRow(PublishedRow):
    key: models.CharField[str, str] = models.CharField(max_length=64)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    authenticated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_oauth_grants"


class ResetTokenRow(PublishedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    issued_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    has_issued_at: models.BooleanField[bool, bool] = models.BooleanField()
    consumed: models.BooleanField[bool, bool] = models.BooleanField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_user_tokens"


class AttributedRow(PublishedRow):
    created_by: models.CharField[str, str] = models.CharField(max_length=64)
    updated_by: models.CharField[str, str] = models.CharField(max_length=64)

    class Meta(PublishedRow.Meta):
        abstract = True


class WorkspaceRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    archived: models.BooleanField[bool, bool] = models.BooleanField()
    role_policy = models.JSONField()
    member_role: str
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_workspaces"


class MemberRow(AttributedRow):
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user: models.ForeignKey[EmployeeRow, EmployeeRow] = models.ForeignKey(
        EmployeeRow,
        to_field="business_id",
        db_column="user_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    user_id: str
    role: models.CharField[str, str] = models.CharField(max_length=16)
    status: models.CharField[str, str] = models.CharField(max_length=16)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_workspace_members"


class InvitationRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    email: models.CharField[str, str] = models.CharField(max_length=254)
    role: models.CharField[str, str] = models.CharField(max_length=16)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    consumed: models.BooleanField[bool, bool] = models.BooleanField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    state: str

    class Meta(AttributedRow.Meta):
        db_table = "veriq_workspace_invites"


class ServiceAccountRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    disabled: models.BooleanField[bool, bool] = models.BooleanField()
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_service_accounts"


class ServiceTokenRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    service_account_id: models.CharField[str, str] = models.CharField(max_length=36)
    token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    purpose: models.CharField[str, str] = models.CharField(max_length=40)
    operation_scopes = models.JSONField(null=True)
    plan_scopes = models.JSONField(null=True)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    consumed_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_consumed_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    revoked_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_revoked_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_service_tokens"


class SecretReferenceRow(AttributedRow):
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    key: models.CharField[str, str] = models.CharField(max_length=160)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_secret_refs"


class CredentialVersionRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    secret_ref: models.CharField[str, str] = models.CharField(max_length=160)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    allowed_identity_ids = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_secret_versions"


class AuthAdapterRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    content_hash: models.CharField[str, str] = models.CharField(max_length=64)
    configuration = models.JSONField()
    revoked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_auth_adapter_versions"


class AuditRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_audit_logs"


class McpReviewRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    employee_id: models.CharField[str, str] = models.CharField(max_length=36)
    tool_name: models.CharField[str, str] = models.CharField(max_length=128)
    operation_name: models.CharField[str, str] = models.CharField(max_length=128)
    contract_version: models.IntegerField[int, int] = models.IntegerField()
    payload_hash: models.CharField[str, str] = models.CharField(max_length=64)
    payload = models.JSONField()
    status: models.CharField[str, str] = models.CharField(max_length=20)
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    decided_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    has_decided_at: models.BooleanField[bool, bool] = models.BooleanField()
    applied_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    has_applied_at: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_mcp_operations"


class NotificationEventRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace: models.ForeignKey[WorkspaceRow, WorkspaceRow] = models.ForeignKey(
        WorkspaceRow,
        to_field="business_id",
        db_column="workspace_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    workspace_id: str
    kind: models.CharField[str, str] = models.CharField(max_length=32)
    subject_id: models.CharField[str, str] = models.CharField(max_length=36)
    occurred_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    payload = models.JSONField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_notification_events"


class NotificationRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    event: models.ForeignKey[NotificationEventRow, NotificationEventRow] = models.ForeignKey(
        NotificationEventRow,
        to_field="business_id",
        db_column="event_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    event_id: str
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_sequence: models.BooleanField[bool, bool] = models.BooleanField()
    deliver_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    read_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_read_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    suppressed_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_suppressed_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_notifications"


class InboxRow(AttributedRow):
    user_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_notification_inbox_states"


class AgentSessionRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    title: models.CharField[str, str] = models.CharField(max_length=160)
    title_locked: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    archived: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_agent_sessions"


class AgentTurnRow(PublishedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session: models.ForeignKey[AgentSessionRow, AgentSessionRow] = models.ForeignKey(
        AgentSessionRow,
        to_field="business_id",
        db_column="session_id",
        db_constraint=False,
        on_delete=models.DO_NOTHING,
    )
    status: models.CharField[str, str] = models.CharField(max_length=16)
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_agent_turns"


class AgentHistoryTurnRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    provider_revision: models.IntegerField[int, int] = models.IntegerField()
    has_provider_revision: models.BooleanField[bool, bool] = models.BooleanField()
    related_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_related_run_id: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    text: models.TextField[str, str] = models.TextField()
    status: models.CharField[str, str] = models.CharField(max_length=16)
    reply: models.TextField[str | None, str | None] = models.TextField(null=True)
    error_code: models.CharField[str, str] = models.CharField(max_length=80)
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField()
    proposal = models.JSONField(null=True)
    receipt = models.JSONField(null=True)
    reasoning_summary: models.TextField[str | None, str | None] = models.TextField(null=True)
    steps = models.JSONField(null=True)
    attachments = models.JSONField(null=True)
    delegation_mode: models.CharField[str, str] = models.CharField(max_length=8)
    has_delegation_mode: models.BooleanField[bool, bool] = models.BooleanField()
    workspace_capability: models.CharField[str, str] = models.CharField(max_length=48)
    has_workspace_capability: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_agent_turns"


class AgentTaskRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    session_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_id: models.CharField[str, str] = models.CharField(max_length=48)
    mode: models.CharField[str, str] = models.CharField(max_length=6)
    state: models.CharField[str, str] = models.CharField(max_length=12)
    error_code_value: models.CharField[str, str] = models.CharField(db_column="error_code", max_length=80)
    has_error_code: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_requested: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_analysis_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    analysis = models.JSONField(null=True)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    next_check_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    has_next_check_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_agent_tasks"

    @property
    def error_code(self) -> str | None:
        return self.error_code_value if self.has_error_code else None


class FormReceiptRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    turn_id: models.CharField[str, str] = models.CharField(max_length=36)
    action: models.CharField[str, str] = models.CharField(max_length=64)
    target_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    has_revision: models.BooleanField[bool, bool] = models.BooleanField()
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_agent_form_receipts"


class ExecutionPlanRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    revision: models.IntegerField[int, int] = models.IntegerField()
    next_sequence: models.IntegerField[int, int] = models.IntegerField()
    archived: models.BooleanField[bool, bool] = models.BooleanField()
    selection = models.JSONField()
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_execution_plans"


class RunRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    idempotency_key: models.CharField[str, str] = models.CharField(max_length=160)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    plan_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_plan_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    plan_revision: models.IntegerField[int, int] = models.IntegerField(default=0)
    has_plan_revision: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    plan_sequence: models.IntegerField[int, int] = models.IntegerField(default=0)
    has_plan_sequence: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    requester_service_token_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_requester_service_token_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    source: models.CharField[str, str] = models.CharField(max_length=24)
    trigger_kind: models.CharField[str, str] = models.CharField(max_length=24)
    state: models.CharField[str, str] = models.CharField(max_length=24)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    outcome_value: models.CharField[str, str] = models.CharField(db_column="outcome", max_length=24)
    has_outcome: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    reason_code_value: models.CharField[str, str] = models.CharField(
        db_column="reason_code", max_length=80
    )
    has_reason_code: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runs"

    @property
    def outcome(self) -> str | None:
        return self.outcome_value if self.has_outcome else None

    @property
    def reason_code(self) -> str | None:
        return self.reason_code_value if self.has_reason_code else None


class CaseExecutionRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    case_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    published_case_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_published_case_version_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    candidate_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_candidate_version_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    source_snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    variant_key: models.CharField[str, str] = models.CharField(max_length=64)
    state: models.CharField[str, str] = models.CharField(max_length=24)
    outcome_value: models.CharField[str, str] = models.CharField(db_column="outcome", max_length=24)
    has_outcome: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    provenance = models.JSONField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_case_executions"

    @property
    def outcome(self) -> str | None:
        return self.outcome_value if self.has_outcome else None


class OfflineImportRow(PublishedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    bundle_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_run_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    declared = models.JSONField()
    verified = models.JSONField()

    class Meta(PublishedRow.Meta):
        db_table = "veriq_offline_imports"


class OfflineAttemptRow(PublishedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    import_id: models.CharField[str, str] = models.CharField(max_length=36)
    local_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    case_execution_id: models.CharField[str, str] = models.CharField(max_length=36)
    attempt_no: models.IntegerField[int, int] = models.IntegerField()
    outcome: models.CharField[str, str] = models.CharField(max_length=24)
    facts = models.JSONField()
    document = models.JSONField()

    class Meta(PublishedRow.Meta):
        db_table = "veriq_offline_attempts"


class OfflineImportUploadRow(PublishedRow):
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
    has_expired_at: models.BooleanField[bool, bool] = models.BooleanField()
    expired_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(PublishedRow.Meta):
        db_table = "veriq_offline_import_uploads"


class ResourceRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_resources"


class ResourceVersionRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_resource_versions"


class ResourceDraftRow(AttributedRow):
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    document_json = models.JSONField()
    last_editor_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_resource_drafts"


class TableQueryContextRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    kind: models.CharField[str, str] = models.CharField(max_length=24)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    byte_count: models.BigIntegerField[int, int] = models.BigIntegerField()
    expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_table_queries"


class TableQueryValueRow(AttributedRow):
    query_id: models.CharField[str, str] = models.CharField(max_length=36)
    row_id: models.CharField[str, str] = models.CharField(max_length=160)
    position: models.IntegerField[int, int] = models.IntegerField()
    value = models.JSONField()
    search_text: models.TextField[str, str] = models.TextField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_table_query_rows"


class ResourceDependencyRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_resource_dependencies"


class RuntimeRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    location: models.CharField[str, str] = models.CharField(max_length=24)
    trust_status: models.CharField[str, str] = models.CharField(max_length=24)
    owner_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_user_id: models.BooleanField[bool, bool] = models.BooleanField()
    owner_service_account_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_owner_service_account_id: models.BooleanField[bool, bool] = models.BooleanField()
    capabilities = models.JSONField()
    last_seen_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_last_seen_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runtimes"


class RuntimeBindingRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runtime_bindings"


class RuntimeGrantRow(AttributedRow):
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    user_id: models.CharField[str, str] = models.CharField(max_length=36)

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runtime_grants"


class RuntimeEnrollmentRow(AttributedRow):
    """物理登记行分别保存审批码和轮询密钥摘要，可选关联和轮询时刻沿用存在标志。"""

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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runtime_enrollments"


class RuntimeTokenRow(AttributedRow):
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

    class Meta(AttributedRow.Meta):
        db_table = "veriq_runtime_tokens"


class WorkspaceMetricRow(PublishedRow):
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)

    class Meta(PublishedRow.Meta):
        abstract = True


class JobRow(WorkspaceMetricRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    subject_id: models.CharField[str, str] = models.CharField(max_length=36)
    state: models.CharField[str, str] = models.CharField(max_length=24)
    fence: models.BigIntegerField[int, int] = models.BigIntegerField(default=0)
    kind: models.CharField[str, str] = models.CharField(max_length=16)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    manifest_hash: models.CharField[str, str] = models.CharField(max_length=64)
    validation_key: models.CharField[str, str] = models.CharField(max_length=64)
    has_validation_key: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    required_capabilities = models.JSONField()
    active_attempt_id_value: models.CharField[str, str] = models.CharField(
        db_column="active_attempt_id", max_length=36
    )
    has_active_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    server_compilation_id_value: models.CharField[str, str] = models.CharField(
        db_column="server_compilation_id", max_length=36
    )
    has_server_compilation_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    server_compile_expires_at_value: models.DateTimeField[datetime, datetime] = (
        models.DateTimeField(db_column="server_compile_expires_at", default=ABSENT_TIME)
    )
    has_server_compile_expires_at: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
    server_compile_preferred_node: models.CharField[str, str] = models.CharField(max_length=36)
    has_server_compile_preferred_node: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
    server_compile_preferred_until: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        default=ABSENT_TIME
    )
    has_server_compile_preferred_until: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
    server_compile_result = models.JSONField(null=True)
    outcome_value: models.CharField[str, str] = models.CharField(db_column="outcome", max_length=24)
    has_outcome: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    wait_reason_value: models.CharField[str, str] = models.CharField(
        db_column="wait_reason", max_length=24
    )
    has_wait_reason: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_run_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    case_execution_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_case_execution_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    requested_runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_requested_runtime_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    requested_location: models.CharField[str, str] = models.CharField(max_length=24)
    has_requested_location: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    max_retries: models.IntegerField[int, int] = models.IntegerField(default=0)
    requester_service_token_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_requester_service_token_id: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
    origin_attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_origin_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_jobs"

    @property
    def active_attempt_id(self) -> str | None:
        return self.active_attempt_id_value if self.has_active_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        return self.server_compilation_id_value if self.has_server_compilation_id else None

    @property
    def server_compile_expires_at(self) -> datetime | None:
        return self.server_compile_expires_at_value if self.has_server_compile_expires_at else None

    @property
    def outcome(self) -> str | None:
        return self.outcome_value if self.has_outcome else None

    @property
    def wait_reason(self) -> str | None:
        return self.wait_reason_value if self.has_wait_reason else None


class ValidationReceiptRow(WorkspaceMetricRow):
    """恢复来源列的存在性，公开逻辑编号仍以业务 UUID 为准。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    resource_id: models.CharField[str, str] = models.CharField(max_length=36)
    job_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    revision: models.BigIntegerField[int, int] = models.BigIntegerField()
    source_hash: models.CharField[str, str] = models.CharField(max_length=64)
    engine_version: models.CharField[str, str] = models.CharField(max_length=80)
    compiled_bundle_sha256: models.CharField[str, str] = models.CharField(max_length=64)
    compiler_trust: models.CharField[str, str] = models.CharField(max_length=24)
    validated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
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

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_validation_receipts"

    @property
    def runtime_id(self) -> str | None:
        return self.runtime_id_value if self.has_runtime_id else None

    @property
    def attempt_id(self) -> str | None:
        return self.attempt_id_value if self.has_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        return self.server_compilation_id_value if self.has_server_compilation_id else None


class AttemptRow(WorkspaceMetricRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    job_id: models.CharField[str, str] = models.CharField(max_length=36)
    phase: models.CharField[str, str] = models.CharField(max_length=24)
    capacity_state: models.CharField[str, str] = models.CharField(max_length=24)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)
    lease_expires_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    lease_token_hash: models.CharField[str, str] = models.CharField(max_length=64)
    fencing_token: models.BigIntegerField[int, int] = models.BigIntegerField()
    last_sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    facts = models.JSONField()
    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    manifest_hash: models.CharField[str, str] = models.CharField(max_length=64)
    attempt_no: models.IntegerField[int, int] = models.IntegerField()
    outcome_value: models.CharField[str, str] = models.CharField(db_column="outcome", max_length=24)
    has_outcome: models.BooleanField[bool, bool] = models.BooleanField()
    execution_provenance = models.JSONField(null=True)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()
    activated_at_value: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        db_column="activated_at"
    )
    has_activated_at: models.BooleanField[bool, bool] = models.BooleanField()
    finished_at_value: models.DateTimeField[datetime, datetime] = models.DateTimeField(
        db_column="finished_at"
    )
    has_finished_at: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_attempts"

    @property
    def outcome(self) -> str | None:
        return self.outcome_value if self.has_outcome else None

    @property
    def activated_at(self) -> datetime | None:
        return self.activated_at_value if self.has_activated_at else None

    @property
    def finished_at(self) -> datetime | None:
        return self.finished_at_value if self.has_finished_at else None


class AttemptEventRow(WorkspaceMetricRow):
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    document = models.JSONField()

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_attempt_events"


class AttemptUploadRow(WorkspaceMetricRow):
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

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_attempt_uploads"


class ResourceLeaseRow(WorkspaceMetricRow):
    state: models.CharField[str, str] = models.CharField(max_length=24)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    pool_key: models.CharField[str, str] = models.CharField(max_length=240)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_resource_leases"


class CapacityPoolRow(PublishedRow):
    key: models.CharField[str, str] = models.CharField(max_length=240)
    limit: models.IntegerField[int, int] = models.IntegerField()
    used: models.IntegerField[int, int] = models.IntegerField()
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        db_table = "veriq_capacity_pools"


class MaintenanceReceiptRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    idempotency_key: models.CharField[str, str] = models.CharField(max_length=160)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    receipt = models.JSONField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_maintenance_receipts"


class BundleRow(WorkspaceMetricRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    manifest_hash: models.CharField[str, str] = models.CharField(max_length=64)
    archive_hash: models.CharField[str, str] = models.CharField(max_length=64)
    snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    contains_draft: models.BooleanField[bool, bool] = models.BooleanField()
    validation_status: models.CharField[str, str] = models.CharField(max_length=20)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_bundles"


class ArtifactRow(WorkspaceMetricRow):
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

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_artifacts"


class ArtifactDeletionRow(WorkspaceMetricRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    sha256: models.CharField[str, str] = models.CharField(max_length=64)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=16)
    storage_incarnation: models.CharField[str, str] = models.CharField(max_length=36)
    has_storage_incarnation: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    has_deleted_at: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    deleted_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(default=ABSENT_TIME)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_artifact_deletions"


class ArtifactPublicationRow(WorkspaceMetricRow):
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

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_artifact_publications"


class AiProviderRow(AttributedRow):
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    revision: models.IntegerField[int, int] = models.IntegerField()
    config = models.JSONField()
    public_base_url: models.CharField[str, str] = models.CharField(max_length=2048)
    has_public_base_url: models.BooleanField[bool, bool] = models.BooleanField()
    enabled: models.BooleanField[bool, bool] = models.BooleanField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    key_id: models.CharField[str, str] = models.CharField(max_length=80)
    key_version: models.CharField[str, str] = models.CharField(max_length=36)
    nonce: models.BinaryField[bytes, bytes] = models.BinaryField()
    ciphertext: models.BinaryField[bytes, bytes] = models.BinaryField()
    key_configured: bool

    class Meta(AttributedRow.Meta):
        db_table = "veriq_ai_providers"


class AiGenerationRow(WorkspaceMetricRow):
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

    class Meta(WorkspaceMetricRow.Meta):
        db_table = "veriq_ai_generations"


class AgentSettingsRow(AttributedRow):
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36, unique=True)
    default_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_default_provider_id: models.BooleanField[bool, bool] = models.BooleanField()
    agent_provider_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_agent_provider_id: models.BooleanField[bool, bool] = models.BooleanField()

    class Meta(AttributedRow.Meta):
        db_table = "veriq_agent_settings"
