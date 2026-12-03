"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from datetime import datetime
from django.db import models
from srv.core.models import AttributedRow, PublishedRow, WorkspaceMetricRow
from srv.persistence.optional_values import ABSENT_TIME


class ExecutionPlanRow(AttributedRow):
    """工作区执行计划以修订区分选择矩阵，并保存归档状态、发起人及分配新运行时使用的下个序号。"""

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
        """计划表保存工作区当前配置，已触发的运行以计划业务编号、触发时的修订及序号保留来源。"""

        db_table = "veriq_execution_plans"


class RunRow(AttributedRow):
    """运行将工作区和发起人绑定到冻结快照及请求摘要，可从计划修订和序号重放原触发结果。"""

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

    class Meta(AttributedRow.Meta):
        """运行投影保留既有物理结论及原因列，并以存在标志区分尚无结果与已有终态的业务含义。"""

        db_table = "veriq_runs"

    @property
    def outcome(self) -> str | None:
        """从存在标志恢复整次运行的可选结论，报告可区分尚无汇总结论与已经登记运行结果的状态。"""
        return self.outcome_value if self.has_outcome else None

    @property
    def reason_code(self) -> str | None:
        """按存在标志读出运行级原因码，状态投影可同时保留已登记的终态原因与尚未登记原因的区别。"""
        return self.reason_code_value if self.has_reason_code else None


class CaseExecutionRow(AttributedRow):
    """运行内的用例执行关联准确版本与变体，记录候选或已发布来源、冻结快照及最终执行结论。"""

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

    class Meta(AttributedRow.Meta):
        """用例执行表保存运行和用例版本的业务编号，报告汇总可按同一运行读取用例变体及来源。"""

        db_table = "veriq_case_executions"

    @property
    def outcome(self) -> str | None:
        """恢复用例变体的可选结论，运行汇总根据当前用例执行记录区分尚无结论与已经报告的结果。"""
        return self.outcome_value if self.has_outcome else None


class JobRow(WorkspaceMetricRow):
    """调度作业保存冻结输入、派发主体及能力需求，通过围栏和活动尝试标识约束当前执行所有权。"""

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

    class Meta(WorkspaceMetricRow.Meta):
        """兼容服务端编译和设备执行共用的作业表，活动尝试、编译记录及等待原因按存在标志恢复。"""

        db_table = "veriq_jobs"

    @property
    def active_attempt_id(self) -> str | None:
        """读取作业当前指派的尝试编号，存在标志关闭时表示作业没有活动尝试，可与实际容量状态分别核对。"""
        return self.active_attempt_id_value if self.has_active_attempt_id else None

    @property
    def server_compilation_id(self) -> str | None:
        """从作业读取已关联的服务端编译编号，派发和校验路径通过该编号追溯用于生成冻结输入的编译记录。"""
        return self.server_compilation_id_value if self.has_server_compilation_id else None

    @property
    def server_compile_expires_at(self) -> datetime | None:
        """按存在标志恢复当前服务端编译的到期时刻，过期处理据此区分已启用编译时限和未设置期限。"""
        return self.server_compile_expires_at_value if self.has_server_compile_expires_at else None

    @property
    def outcome(self) -> str | None:
        """读取作业级最终结果的可选值，运行投影可在重试或派发期间保留尚未形成作业结论的状态。"""
        return self.outcome_value if self.has_outcome else None

    @property
    def wait_reason(self) -> str | None:
        """按存在标志读出当前作业的等待原因，调度可从展示结果中区分明确的等待原因与尚未写入原因。"""
        return self.wait_reason_value if self.has_wait_reason else None


class AttemptRow(WorkspaceMetricRow):
    """尝试将作业绑定到具体设备、租约和围栏，保存执行阶段、容量状态及最近接收的报告序号。"""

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

    class Meta(WorkspaceMetricRow.Meta):
        """租约和执行事实共用同一张尝试物理表，激活与结束时刻及结论按照各自的存在标志恢复。"""

        db_table = "veriq_attempts"

    @property
    def outcome(self) -> str | None:
        """单独恢复一次尝试的可选结论，后续作业重试仍可在运行报告中读取该次尝试已经登记的结果。"""
        return self.outcome_value if self.has_outcome else None

    @property
    def activated_at(self) -> datetime | None:
        """按存在标志恢复设备实际激活时刻，已领取尚未激活的原尝试仍可通过空值触发专门的关闭流程。"""
        return self.activated_at_value if self.has_activated_at else None

    @property
    def finished_at(self) -> datetime | None:
        """按存在标志恢复尝试完成时刻，历史投影可以把尚未结束的租约阶段与已有完成记录分别呈现。"""
        return self.finished_at_value if self.has_finished_at else None

    @property
    def finish_hash(self) -> str | None:
        """按存在标志恢复完成请求摘要，重放可核对原报告，未激活关闭也能排除已经形成完成记录的尝试。"""
        return self.finish_hash_value if self.has_finish_hash else None


class ClaimReceiptRow(AttributedRow):
    """领取回执按设备和原请求编号唯一定位，在同一安装事务保存绑定工作区、请求摘要及可选尝试。"""

    runtime_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    client_request_id: models.CharField[str, str] = models.CharField(max_length=36)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36, default="")
    has_attempt_id: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField()

    class Meta(AttributedRow.Meta):
        """映射既有领取回执表及其独立物理主键，设备与编号的唯一约束仍由当前 MySQL 迁移负责。"""

        db_table = "veriq_claim_receipts"


class AttemptEventRow(WorkspaceMetricRow):
    """保存指定工作区和尝试的报告事件序号及原始业务文档，续读依据该尝试的有序位置推进。"""

    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    sequence: models.BigIntegerField[int, int] = models.BigIntegerField()
    event_hash: models.CharField[str, str] = models.CharField(max_length=64)
    document = models.JSONField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """将尝试业务编号和事件序号映射到既有报告事件表，工作区列支持授权范围内的事件查询。"""

        db_table = "veriq_attempt_events"


class ResourceLeaseRow(WorkspaceMetricRow):
    """容量资源租约按工作区、尝试和池键关联分配记录，状态区分仍占用、隔离及已释放的容量。"""

    state: models.CharField[str, str] = models.CharField(max_length=24)
    attempt_id: models.CharField[str, str] = models.CharField(max_length=36)
    pool_key: models.CharField[str, str] = models.CharField(max_length=240)
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(WorkspaceMetricRow.Meta):
        """将资源租约和容量池键映射到现行分配表，释放流程可核对原尝试及租约状态后更新池计数。"""

        db_table = "veriq_resource_leases"


class CapacityPoolRow(PublishedRow):
    """容量池以分配键保存上限和已用计数，回收和派发使用同一个池键协调对共享容量的写入。"""

    key: models.CharField[str, str] = models.CharField(max_length=240)
    limit: models.IntegerField[int, int] = models.IntegerField()
    used: models.IntegerField[int, int] = models.IntegerField()
    created_by: models.CharField[str, str] = models.CharField(max_length=96)
    updated_by: models.CharField[str, str] = models.CharField(max_length=96)

    class Meta(PublishedRow.Meta):
        """容量池表保留按池键读取的并发计数，分配规则通过池键确定容量对应的安装、工作区或设备范围。"""

        db_table = "veriq_capacity_pools"


class MaintenanceReceiptRow(AttributedRow):
    """维护回执绑定工作区、幂等键与请求摘要，保存原操作结果供相同内容的批次按请求号重放。"""

    business_id: models.CharField[str, str] = models.CharField(max_length=36)
    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)
    idempotency_key: models.CharField[str, str] = models.CharField(max_length=160)
    request_hash: models.CharField[str, str] = models.CharField(max_length=64)
    receipt = models.JSONField()

    class Meta(AttributedRow.Meta):
        """将维护批次回执映射到既有范围与幂等记录，重复请求先按工作区匹配，再复核请求摘要。"""

        db_table = "veriq_maintenance_receipts"
