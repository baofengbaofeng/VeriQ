"""Map the current physical tables created by Django installation migrations."""

from __future__ import annotations

from datetime import datetime
from django.db import models
from django.db.models.functions import Now
from srv.core.models import AttributedRow, PublishedRow, WorkspaceMetricRow
from srv.persistence.optional_values import ABSENT_TIME


class ExecutionPlanRow(AttributedRow):
    """Workspace execution plans distinguish selection matrices by revision.

    They store archive state, initiator, and the next sequence number used when allocating a new run.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    name: models.CharField[str, str] = models.CharField(max_length=160)
    revision: models.IntegerField[int, int] = models.IntegerField()
    next_sequence: models.IntegerField[int, int] = models.IntegerField()
    archived: models.BooleanField[bool, bool] = models.BooleanField()
    selection = models.JSONField()
    initiator_user_id: models.CharField[str, str] = models.CharField(max_length=36)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The plan table stores the workspace's current configuration.

        Triggered runs keep provenance through the plan business ID, revision at trigger time, and
        sequence number.
        """

        db_table = "veriq_execution_plans"


class RunRow(AttributedRow):
    """Runs bind the workspace and initiator to the frozen snapshot and request digest.

    The original trigger result can be replayed from the plan revision and sequence number.
    """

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
    has_requester_service_token_id: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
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

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The run projection keeps existing physical outcome and reason columns.

        Presence flags distinguish no result yet from an existing terminal business meaning.
        """

        db_table = "veriq_runs"

    @property
    def outcome(self) -> str | None:
        """Recover the whole run's optional outcome from presence flags.

        Reports can distinguish no summary outcome from an already registered run result.
        """
        return self.outcome_value if self.has_outcome else None

    @property
    def reason_code(self) -> str | None:
        """Read the run-level reason code according to presence flags.

        State projection can distinguish a registered terminal reason from no registered reason.
        """
        return self.reason_code_value if self.has_reason_code else None


class CaseExecutionRow(AttributedRow):
    """Case executions within a run link the exact version and variant.

    They record candidate or published source, frozen snapshot, and final execution outcome.
    """

    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    run_id: models.CharField[str, str] = models.CharField(max_length=36)
    case_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    published_case_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_published_case_version_id: models.BooleanField[bool, bool] = models.BooleanField(
        default=False
    )
    candidate_version_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_candidate_version_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    source_snapshot_hash: models.CharField[str, str] = models.CharField(max_length=64)
    variant_key: models.CharField[str, str] = models.CharField(max_length=64)
    state: models.CharField[str, str] = models.CharField(max_length=24)
    outcome_value: models.CharField[str, str] = models.CharField(db_column="outcome", max_length=24)
    has_outcome: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    provenance = models.JSONField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """The case execution table stores business IDs of run and case version.

        Report summaries can read case variants and sources for the same run.
        """

        db_table = "veriq_case_executions"

    @property
    def outcome(self) -> str | None:
        """Recover the case variant's optional outcome.

        Run summaries use current case execution records to distinguish no outcome from an already
        reported result.
        """
        return self.outcome_value if self.has_outcome else None


class JobRow(WorkspaceMetricRow):
    """Scheduled jobs store frozen input, dispatching principal, and capability requirements.

    The fence and active attempt ID constrain current execution ownership.
    """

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
    maintenance_id: models.CharField[str, str] = models.CharField(max_length=36)
    has_maintenance_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Share the job table between server compilation and device execution.

        Active attempts, compilation records, and wait reasons are recovered via presence flags.
        """

        db_table = "veriq_jobs"

    @property
    def active_attempt_id(self) -> str | None:
        """Read the job's currently assigned attempt ID.

        A closed presence flag means no active attempt, checked separately from actual capacity state.
        """
        return self.active_attempt_id_value if self.has_active_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        """Read the linked server compilation ID from the job.

        Dispatch and validation paths use it to trace the compilation record that generated the frozen
        input.
        """
        return self.server_compilation_id_value if self.has_server_compilation_id else None

    @property
    def server_compile_expires_at(self) -> datetime | None:
        """Recover the current server compilation's expiry via presence flags.

        Expiry handling distinguishes an enabled compilation deadline from no deadline.
        """
        return self.server_compile_expires_at_value if self.has_server_compile_expires_at else None

    @property
    def outcome(self) -> str | None:
        """Read the job-level final outcome's optional value.

        Run projection can preserve a state with no job outcome yet during retry or dispatch.
        """
        return self.outcome_value if self.has_outcome else None

    @property
    def wait_reason(self) -> str | None:
        """Read the current job's wait reason according to presence flags.

        Scheduling can distinguish an explicit wait reason from one not yet written.
        """
        return self.wait_reason_value if self.has_wait_reason else None


class AttemptRow(WorkspaceMetricRow):
    """Attempts bind a job to a concrete device, lease, and fence.

    They store execution phase, capacity state, and the last received report sequence number.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    job_id: models.CharField[str, str] = models.CharField(max_length=36)
    phase: models.CharField[str, str] = models.CharField(max_length=24)
    capacity_state: models.CharField[str, str] = models.CharField(max_length=24)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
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
    finish_hash_value: models.CharField[str, str] = models.CharField(
        db_column="finish_hash", max_length=64
    )
    has_finish_hash: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    finish_receipt = models.JSONField(null=True)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Lease and execution facts share the attempt physical table.

        Activation and completion times and outcomes are recovered via their own presence flags.
        """

        db_table = "veriq_attempts"

    @property
    def outcome(self) -> str | None:
        """Recover one attempt's optional outcome separately.

        A later job retry can still read that attempt's registered result in the run report.
        """
        return self.outcome_value if self.has_outcome else None

    @property
    def activated_at(self) -> datetime | None:
        """Recover the device's actual activation time via presence flags.

        A claimed but not-yet-activated original attempt can still trigger the dedicated close flow
        through a null value.
        """
        return self.activated_at_value if self.has_activated_at else None

    @property
    def finished_at(self) -> datetime | None:
        """Recover the attempt completion time via presence flags.

        History projection can show an unfinished lease phase separately from an existing completion
        record.
        """
        return self.finished_at_value if self.has_finished_at else None

    @property
    def finish_hash(self) -> str | None:
        """Recover the completion request digest via presence flags.

        Replay can verify the original report, and unactivated close can exclude attempts that already
        formed a completion record.
        """
        return self.finish_hash_value if self.has_finish_hash else None


class ClaimReceiptRow(AttributedRow):
    """Claim receipts are uniquely located by device and original request ID.

    The same installation transaction stores the bound workspace, request digest, and optional
    attempt.
    """

    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    client_request_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Map the existing claim receipt table and its independent physical primary key.

        Current MySQL migrations still enforce the device-and-ID uniqueness constraint.
        """

        db_table = "veriq_claim_receipts"


class AttemptEventRow(WorkspaceMetricRow):
    """Store report event sequence numbers and raw business documents for the given workspace and attempt.

    Continued reads advance by the attempt's ordered positions.
    """

    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    event_hash: models.CharField[str, str] = models.CharField(max_length=64)
    document = models.JSONField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Map attempt business ID and event sequence to the existing report event table.

        The workspace column supports event queries within the authorization scope.
        """

        db_table = "veriq_attempt_events"


class ResourceLeaseRow(WorkspaceMetricRow):
    """Capacity resource leases link allocation records by workspace, attempt, and pool key.

    State distinguishes held, isolated, and released capacity.
    """

    state: models.CharField[str, str] = models.CharField(max_length=24)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    pool_key: models.CharField[str, str] = models.CharField(max_length=240)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(WorkspaceMetricRow.Meta):
        """Map resource leases and capacity pool keys to the current allocation table.

        The release flow checks the original attempt and lease state before updating pool counts.
        """

        db_table = "veriq_resource_leases"


class CapacityPoolRow(PublishedRow):
    """Capacity pools store limits and used counts by allocation key.

    Reclamation and dispatch use the same pool key to coordinate writes to shared capacity.
    """

    key: models.CharField[str, str] = models.CharField(max_length=240)
    limit: models.IntegerField[int, int] = models.IntegerField()
    used: models.IntegerField[int, int] = models.IntegerField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(PublishedRow.Meta):
        """The capacity pool table keeps concurrent counts read by pool key.

        Allocation rules use the pool key to determine whether capacity belongs to the installation,
        workspace, or device scope.
        """

        db_table = "veriq_capacity_pools"


class MaintenanceReceiptRow(AttributedRow):
    """Maintenance receipts bind workspace, idempotency key, and request digest.

    The original operation result is stored for batches with the same content to replay by request ID.
    """

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    idempotency_key: models.CharField[str, str] = models.CharField(max_length=160)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    receipt = models.JSONField()

    # Django reads this class as declarative metadata.
    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Map maintenance batch receipts to existing scope and idempotency records.

        A repeated request matches by workspace first, then rechecks the request digest.
        """

        db_table = "veriq_maintenance_receipts"
