"""可选外键和活动唯一键使用零或一条有类型的关系。每行关联唯一来源和真实目标，具备完整审计列。

迁移安装的数据库触发器在修改来源的同一条语句中维护对应关系。
"""

from dataclasses import dataclass
from typing import Any

from sqlalchemy import (
    BigInteger,
    Column,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    MetaData,
    UniqueConstraint,
)

from .schema_standard import schema_name, standard_table


@dataclass(frozen=True)
class Reference:
    """真实外键两侧列顺序及级联规则，与工作区范围一并固定。"""

    target: str
    source_columns: tuple[str, ...]
    target_columns: tuple[str, ...]
    cascade_delete: bool = False


def ref(
    target: str, columns: str, target_columns: str = "business_id", *, cascade: bool = False
) -> Reference:
    return Reference(target, tuple(columns.split()), tuple(target_columns.split()), cascade)


@dataclass(frozen=True)
class Relation:
    """由单一来源拥有的目标关系、存在条件及活动唯一键。"""

    source: str
    name: str
    present: str
    references: tuple[Reference, ...]
    extra: tuple[str, ...]
    unique: tuple[str, ...]

    @property
    def fields(self) -> tuple[str, ...]:
        names = [*self.extra, *self.unique]
        for fk in self.references:
            names.extend(fk.source_columns)
        return tuple(dict.fromkeys(n for n in names if n != "source_row_id"))


def relation(
    source: str, name: str, present: str, *references: Reference, extra: str = "", unique: str = ""
) -> Relation:
    return Relation(
        "veriq_" + source,
        "veriq_" + name,
        present,
        references,
        tuple(extra.split()),
        tuple(unique.split()),
    )


RELATIONS = (
    relation("audit_logs", "audit_workspaces", "workspace_id", ref("workspaces", "workspace_id")),
    relation("notifications", "notification_deliveries", "sequence", unique="user_id sequence"),
    relation(
        "notifications",
        "notification_reads",
        "read_at",
        ref("notification_deliveries", "source_row_id", "source_row_id", cascade=True),
        extra="read_at user_id sequence",
    ),
    relation(
        "artifact_publications",
        "publication_attempt_uploads",
        "upload_id",
        ref("attempt_uploads", "upload_id"),
    ),
    relation(
        "artifact_publications",
        "publication_offline_uploads",
        "offline_upload_id",
        ref("offline_import_uploads", "workspace_id offline_upload_id", "workspace_id business_id"),
    ),
    relation("jobs", "job_validation_keys", "validation_key", unique="workspace_id validation_key"),
    relation(
        "jobs",
        "job_server_compilations",
        "server_compilation_id",
        unique="workspace_id business_id server_compilation_id",
    ),
    relation(
        "jobs",
        "job_active_attempts",
        "active_attempt_id",
        ref(
            "attempts",
            "workspace_id business_id active_attempt_id",
            "workspace_id job_id business_id",
        ),
    ),
    relation(
        "jobs",
        "job_test_subjects",
        "run_id",
        ref(
            "case_executions",
            "workspace_id run_id case_execution_id",
            "workspace_id run_id business_id",
        ),
        ref("case_executions", "workspace_id case_execution_id", "workspace_id business_id"),
        ref("runs", "workspace_id run_id", "workspace_id business_id"),
    ),
    relation(
        "jobs",
        "job_request_tokens",
        "requester_service_token_id",
        ref("service_tokens", "requester_service_token_id"),
    ),
    relation(
        "jobs",
        "job_origin_attempts",
        "origin_attempt_id",
        ref("attempts", "workspace_id origin_attempt_id", "workspace_id business_id"),
    ),
    relation(
        "jobs",
        "job_maintenance_receipts",
        "maintenance_id",
        ref("maintenance_receipts", "workspace_id maintenance_id", "workspace_id business_id"),
    ),
    relation(
        "validation_receipts",
        "validation_server_sources",
        "server_compilation_id",
        ref(
            "job_server_compilations",
            "workspace_id job_id server_compilation_id",
            "workspace_id business_id server_compilation_id",
        ),
    ),
    relation(
        "validation_receipts",
        "validation_runtime_sources",
        "attempt_id",
        ref(
            "attempts",
            "workspace_id job_id attempt_id runtime_id",
            "workspace_id job_id business_id runtime_id",
        ),
    ),
    relation("runtimes", "runtime_user_owners", "owner_user_id", ref("users", "owner_user_id")),
    relation(
        "runtimes",
        "runtime_service_owners",
        "owner_service_account_id",
        ref("service_accounts", "owner_service_account_id"),
    ),
    relation(
        "runtime_enrollments", "enrollment_runtimes", "runtime_id", ref("runtimes", "runtime_id")
    ),
    relation(
        "runs",
        "run_plans",
        "plan_id",
        ref("execution_plans", "workspace_id plan_id", "workspace_id business_id"),
        unique="plan_id plan_sequence",
        extra="plan_revision",
    ),
    relation(
        "runs",
        "run_request_tokens",
        "requester_service_token_id",
        ref("service_tokens", "requester_service_token_id"),
    ),
    relation(
        "case_executions",
        "case_published_sources",
        "published_case_version_id",
        ref(
            "resource_versions",
            "workspace_id published_case_version_id",
            "workspace_id business_id",
        ),
    ),
    relation(
        "claim_receipts",
        "claim_attempts",
        "attempt_id",
        ref(
            "attempts", "workspace_id attempt_id runtime_id", "workspace_id business_id runtime_id"
        ),
    ),
    relation(
        "agent_settings",
        "agent_default_providers",
        "default_provider_id",
        ref("ai_providers", "default_provider_id"),
    ),
    relation(
        "agent_settings",
        "agent_selected_providers",
        "agent_provider_id",
        ref("ai_providers", "agent_provider_id"),
    ),
    relation(
        "agent_turns",
        "agent_turn_providers",
        "provider_id",
        ref("ai_providers", "provider_id"),
        extra="provider_revision",
    ),
    relation("agent_turns", "agent_turn_runs", "related_run_id", ref("runs", "related_run_id")),
    relation("bundle_exports", "export_bundles", "bundle_id", ref("bundles", "bundle_id")),
)


def register_relations(metadata: MetaData) -> None:
    """在共享元数据中登记带真实父外键、目标外键和单值性的关系表。"""
    for relation_spec in RELATIONS:
        source = metadata.tables[relation_spec.source]
        columns: list[Any] = [
            Column(
                "source_row_id",
                BigInteger,
                ForeignKey(source.c._db_id, ondelete="CASCADE"),
                primary_key=True,
            ),
            *(Column(name, source.c[name].type, nullable=False) for name in relation_spec.fields),
        ]
        for fk in relation_spec.references:
            columns.append(
                ForeignKeyConstraint(
                    fk.source_columns,
                    [f"veriq_{fk.target}.{name}" for name in fk.target_columns],
                    ondelete="CASCADE" if fk.cascade_delete else None,
                )
            )
        if relation_spec.unique:
            columns.append(UniqueConstraint(*relation_spec.unique))
        table = standard_table(relation_spec.name, metadata, *columns)
        table.info["witness_source"] = relation_spec.source


# 保留原先由可选外键及唯一索引提供的业务查询路径；按存在条件执行的范围查询使用专门索引。
OPTIONAL_INDEXES = (
    ("veriq_notifications", "has_sequence, has_suppressed_at, deliver_at, business_id"),
    ("veriq_notifications", "user_id, sequence"),
    ("veriq_notifications", "user_id, has_sequence, sequence"),
    ("veriq_artifact_deletions", "workspace_id, has_deleted_at, deleted_at"),
    ("veriq_artifact_publications", "upload_id"),
    ("veriq_artifact_publications", "workspace_id, offline_upload_id"),
    ("veriq_jobs", "workspace_id, validation_key"),
    ("veriq_jobs", "workspace_id, business_id, server_compilation_id"),
    ("veriq_jobs", "state, has_server_compile_expires_at, server_compile_expires_at, workspace_id"),
    ("veriq_jobs", "workspace_id, origin_attempt_id"),
    ("veriq_jobs", "workspace_id, maintenance_id"),
    ("veriq_jobs", "workspace_id, business_id, active_attempt_id"),
    ("veriq_jobs", "requester_service_token_id"),
    ("veriq_jobs", "workspace_id, run_id, case_execution_id"),
    ("veriq_jobs", "workspace_id, case_execution_id"),
    ("veriq_validation_receipts", "workspace_id, job_id, server_compilation_id"),
    ("veriq_validation_receipts", "workspace_id, job_id, attempt_id, runtime_id"),
    ("veriq_runtimes", "owner_service_account_id"),
    ("veriq_runtimes", "owner_user_id"),
    ("veriq_runtime_enrollments", "runtime_id"),
    ("veriq_runs", "plan_id, plan_sequence"),
    ("veriq_runs", "requester_service_token_id"),
    ("veriq_runs", "workspace_id, plan_id"),
    ("veriq_case_executions", "workspace_id, published_case_version_id"),
    ("veriq_claim_receipts", "workspace_id, attempt_id, runtime_id"),
    ("veriq_claim_receipts", "runtime_id, has_attempt_id, attempt_id"),
    ("veriq_agent_settings", "default_provider_id"),
    ("veriq_agent_settings", "agent_provider_id"),
    ("veriq_agent_turns", "related_run_id"),
    ("veriq_agent_turns", "provider_id"),
    ("veriq_agent_tasks", "has_next_check_at, next_check_at, business_id"),
    ("veriq_bundle_exports", "bundle_id"),
)


def register_optional_indexes(metadata: MetaData) -> None:
    """给范围查询保留此前由可选关系自动建立的索引。"""
    for table_name, field_list in OPTIONAL_INDEXES:
        table = metadata.tables[table_name]
        fields = field_list.split(", ")
        Index(
            schema_name("idx", table_name, "_".join(fields)), *(table.c[field] for field in fields)
        )
