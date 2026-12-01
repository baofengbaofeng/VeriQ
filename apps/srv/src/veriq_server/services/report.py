"""
报告服务在 Workspace 授权下读取 Run 与 Attempt 的事件和产物元数据，供报告和审计使用。

在线投影使用 redact 递归脱敏，离线事件只提供结构字段，offline_report 保留保守的正式门禁。
下载 Trace 等受限产物的原始字节，另须 Workspace 的 MANAGE_ENVIRONMENT 权限和精确 Attempt 关联。
"""

import base64
import json
from hashlib import sha256
from typing import Any
from urllib.parse import quote
from sqlalchemy import Select, case as sql_case, distinct, func, select
from sqlalchemy.orm import load_only
from sqlalchemy.ext.asyncio import AsyncSession
from ..auth.authorization import WorkspaceScope
from ..credentials.crypto import EncryptedValue
from ..credentials.service import configured_keyring
from ..db import (
    Run,
    CaseExecution,
    Job,
    Attempt,
    AttemptEvent,
    AttemptUpload,
    Artifact,
    User,
    SecretVersion,
    AuditLog,
    OfflineImport,
    OfflineAttempt,
    OfflineImportUpload,
)
from ..pagination import Page
from ..service import Problem, stamp
from ..contracts import canonical_bytes, validate_schema
from cryptography.exceptions import InvalidTag
from ..settings import Settings
from .workspace import WorkspaceRepository
from .execution_principal import ServicePrincipal
from .runs import run_dto
from .gate import ReportAuthorities, gate, current_gate, report_authorities

SENSITIVE = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "cleanuptoken",
    "x-veriq-lease-token",
    "x-veriq-fencing-token",
    "password",
    "token",
    "storagestate",
}


def protected_string_variants(secrets: set[str]) -> list[str]:
    """列出模型和报告需要共同识别的秘密表示，长形式优先匹配，避免只替换重叠编码中较短的一部分。"""
    return sorted(
        {
            v
            for s in secrets
            for v in (s, quote(s, safe=""), base64.b64encode(s.encode()).decode())
            if v
        },
        key=len,
        reverse=True,
    )


def redact(value: Any, secrets: set[str], *, dynamic_keys: bool = True) -> Any:
    """递归脱敏结构中的秘密字符串与动态键，避免报告响应泄露凭据材料，redact 遵守本文件边界，失败返回稳定 Problem。
    redact 处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
    """
    protected = protected_string_variants(secrets)

    def visit(item: Any) -> Any:
        if isinstance(item, str):
            for secret in protected:
                item = item.replace(secret, "[REDACTED]")
            return item
        if isinstance(item, list):
            return [visit(v) for v in item]
        if isinstance(item, dict):
            # 动态 JSON 对象的任一键命中受保护值时，整对象都替换为 [REDACTED]，避免逐个改写键名
            # 时合并不同成员，或撞上已经存在的字面键 [REDACTED]。
            if dynamic_keys and any(secret in k for k in item for secret in protected):
                return "[REDACTED]"
            if str(item.get("name", "")).lower() in SENSITIVE and "value" in item:
                item = {**item, "value": "[REDACTED]"}
            return {
                k: "[REDACTED]" if k.lower() in SENSITIVE else visit(v) for k, v in item.items()
            }
        return item

    return visit(value)


def _combined_gate(run: Run, gates: list[dict[str, Any]]) -> dict[str, Any]:
    """完整报告与交互报告头按同一规则合并尝试门禁，使无执行记录与运行未通过时的原因在两处一致。"""
    reasons = sorted({reason for item in gates for reason in item["reasons"]})
    if run.outcome != "PASSED":
        reasons.append("RUN_NOT_PASSED")
    if not gates:
        reasons.append("NO_EXECUTION")
    return {"passed": not reasons, "reasons": reasons}


class ReportService:
    """组装报告 DTO、事件流、产物列表与审计页，强制 Workspace 边界，ReportService 遵守本文件边界。ReportService
    处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

    Trace。
    """

    def __init__(self, session: AsyncSession, user: User | ServicePrincipal, settings: Settings):
        """报告服务接收员工或独立服务主体以复用同一权威运行事实，服务主体仅供安全计划摘要路径使用；原始事件、
        制品和审计入口仍明确要求员工，不能因为支持 CI 汇总而继承原始证据访问权。
        """
        self.session, self.user, self.settings = session, user, settings

    def employee(self) -> User:
        """普通事件、证据和审计读取仍必须由员工主体发起，执行令牌只能使用按计划授权的运行汇总；
        此处集中拒绝独立服务主体，避免新增安全摘要接口时意外扩大原始报告材料的访问面。
        """
        if isinstance(self.user, ServicePrincipal):
            raise Problem(403, "EMPLOYEE_REQUIRED", "Employee report permission required")
        return self.user

    async def run(self, scope: WorkspaceScope, run_id: str) -> Run:
        """加载运行前按主体类型检查当前空间成员权或显式计划读取范围，服务令牌还需保有快照设备的当前授权；
        离线导入不进入服务计划读取路径，跨空间编号始终不能用于绕过归属校验。
        """
        if isinstance(self.user, ServicePrincipal):
            return await self.user.run(self.session, scope.workspace_id, run_id)
        await WorkspaceRepository(self.session, scope).authorize(self.employee())
        run = await self.session.get(Run, run_id)
        if not run or run.workspace_id != scope.workspace_id:
            raise Problem(404, "RUN_NOT_FOUND", "Run not found")
        return run

    async def attempts(self, scope: WorkspaceScope, run_id: str) -> list[Attempt | OfflineAttempt]:
        """列出 Run 下在线与离线 Attempt，供报告时间线展示，ReportService.attempts 遵守本文件边界。attempts
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        return await self._attempts(await self.run(scope, run_id))

    async def _attempts(
        self, run: Run, case_ids: list[str] | None = None
    ) -> list[Attempt | OfflineAttempt]:
        """按照已授权运行的来源读取在线或离线尝试，使用稳定标识排序以保持事件游标与报告内的尝试对应。"""
        if run.source == "OFFLINE_IMPORT":
            return list(
                (
                    await self.session.execute(
                        select(OfflineAttempt)
                        .join(OfflineImport, OfflineImport.id == OfflineAttempt.import_id)
                        .where(
                            OfflineAttempt.workspace_id == run.workspace_id,
                            OfflineImport.run_id == run.id,
                            *(
                                [OfflineAttempt.case_execution_id.in_(case_ids)]
                                if case_ids is not None
                                else []
                            ),
                        )
                        .order_by(OfflineAttempt.id)
                        .limit(2001)
                    )
                ).scalars()
            )
        return list(
            (
                await self.session.execute(
                    select(Attempt)
                    .join(Job, Job.id == Attempt.job_id)
                    .where(
                        Job.workspace_id == run.workspace_id,
                        Job.has_run_id.is_(True),
                        Job.run_id_value == run.id,
                        Job.kind == "TEST",
                        *([Job.case_execution_id.in_(case_ids)] if case_ids is not None else []),
                    )
                    .order_by(Attempt.id)
                    .limit(2001)
                )
            ).scalars()
        )

    async def _checked_report_queries(
        self, scope: WorkspaceScope, run: Run
    ) -> tuple[Select[Any], Select[Any]]:
        """全部报告入口在同一快照检查运行的保留期限和行数上限，任何页外记录到期也关闭读取。"""
        run_id = run.id
        cases = select(CaseExecution).where(
            CaseExecution.workspace_id == scope.workspace_id, CaseExecution.run_id == run_id
        )
        attempts: Select[Any]
        if run.source == "OFFLINE_IMPORT":
            attempts = (
                select(OfflineAttempt)
                .join(OfflineImport, OfflineImport.id == OfflineAttempt.import_id)
                .where(
                    OfflineAttempt.workspace_id == scope.workspace_id,
                    OfflineImport.run_id == run_id,
                )
            )
            facts = OfflineAttempt.facts
        else:
            attempts = (
                select(Attempt)
                .join(Job, Job.id == Attempt.job_id)
                .where(
                    Job.workspace_id == scope.workspace_id,
                    Job.has_run_id.is_(True),
                    Job.run_id_value == run_id,
                    Job.kind == "TEST",
                )
            )
            facts = Attempt.facts
        for query, metadata, bound in (
            (cases, CaseExecution.provenance, 1000),
            (attempts, facts, 2000),
        ):
            expired = metadata["metadataExpiredAt"].as_string()
            if await self.session.scalar(
                query.with_only_columns(func.count()).where(
                    expired.is_not(None), expired.not_in(["", "null"])
                )
            ):
                raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
            if (
                await self.session.scalar(select(func.count()).select_from(query.subquery())) or 0
            ) > bound:
                raise Problem(409, "REPORT_LIMIT", "Run exceeds the admitted report bound")
        return cases, attempts

    async def header(
        self, scope: WorkspaceScope, run_id: str, authorities: ReportAuthorities | None = None
    ) -> dict[str, Any]:
        """统计在 SQL 内汇总；门禁仅投影尝试结果、资格与请求主体，避免构建未选择用例的事实、补偿和证据树。"""
        run = await self.run(scope, run_id)
        cases, attempts = await self._checked_report_queries(scope, run)
        count, finished = (
            await self.session.execute(
                cases.with_only_columns(
                    func.count(CaseExecution.id),
                    func.count(sql_case((CaseExecution.state == "FINISHED", 1))),
                )
            )
        ).one()
        offline = run.source == "OFFLINE_IMPORT"
        model = OfflineAttempt if offline else Attempt
        case_id = OfflineAttempt.case_execution_id if offline else Job.case_execution_id
        first_pass, retry_pass, errors = (
            await self.session.execute(
                attempts.with_only_columns(
                    func.count(
                        distinct(
                            sql_case(
                                ((model.attempt_no == 1) & (model.outcome == "PASSED"), case_id)
                            )
                        )
                    ),
                    func.count(
                        distinct(
                            sql_case(
                                ((model.attempt_no == 2) & (model.outcome == "PASSED"), case_id)
                            )
                        )
                    ),
                    func.count(sql_case((model.outcome == "ERROR", 1))),
                )
            )
        ).one()
        if offline:
            execution = current = {
                "passed": False,
                "reasons": ["OFFLINE_IMPORT", "RESULT_AUTHENTICITY_UNVERIFIED"],
            }
        else:
            # 保留 ORM 的资格计算函数，仅装载其所需字段，历史正文和 Attempt facts 留在详情接口。
            records = (
                await self.session.execute(
                    attempts.add_columns(Job.created_by, Job.requester_service_token_id).options(
                        load_only(
                            Attempt.job_id,
                            Attempt.runtime_id,
                            Attempt.has_outcome,
                            Attempt.outcome_value,
                            Attempt.execution_provenance,
                        )
                    )
                )
            ).all()
            if authorities is None:
                authorities = await report_authorities(
                    self.session,
                    scope.workspace_id,
                    {(a.job_id, a.runtime_id): (actor, token) for a, actor, token in records},
                )
            execution = _combined_gate(
                run, [gate(a.outcome, a.execution_provenance) for a, _, _ in records]
            )
            current = _combined_gate(
                run, [current_gate(a, authorities[(a.job_id, a.runtime_id)]) for a, _, _ in records]
            )
        return {
            "run": run_dto(run),
            "gateAtExecution": execution,
            "gateNow": current,
            "finishedCaseCount": finished,
            "statistics": {
                "caseCount": count,
                "firstPassCount": first_pass,
                "retryPassCount": retry_pass,
                "infrastructureErrorCount": errors,
            },
        }

    async def case_page(
        self, scope: WorkspaceScope, run_id: str, page: Page, *, outcome: str | None = None
    ) -> dict[str, Any]:
        """查询当前页用例及其尝试之前先检查整次运行，页外记录过期或超过准入上限时同样拒绝结果。"""
        run = await self.run(scope, run_id)
        cases, _ = await self._checked_report_queries(scope, run)
        if outcome is not None:
            cases = cases.where(CaseExecution.outcome == outcome)
        rows, total = await page.rows(
            self.session,
            cases.order_by(CaseExecution.id),
            CaseExecution.id,
            CaseExecution.case_version_id,
            CaseExecution.state,
            CaseExecution.outcome,
        )
        report = await self.get(scope, run_id, case_ids=[case.id for (case,) in rows])
        return page.result(report["cases"], total)

    async def get(
        self,
        scope: WorkspaceScope,
        run_id: str,
        *,
        authorities: ReportAuthorities | None = None,
        case_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """重新核验当前主体对运行的访问权，流订阅可复用本轮一致读验证的设备门禁来组装同一份报告。"""
        run = await self.run(scope, run_id)
        if run.source == "OFFLINE_IMPORT":
            return await self.offline_report(scope, run, case_ids=case_ids)
        cases = list(
            (
                await self.session.execute(
                    select(CaseExecution)
                    .where(
                        CaseExecution.workspace_id == scope.workspace_id,
                        CaseExecution.run_id == run_id,
                        *([CaseExecution.id.in_(case_ids)] if case_ids is not None else []),
                    )
                    .order_by(CaseExecution.id)
                    .limit(1001)
                )
            ).scalars()
        )
        attempts = [a for a in await self._attempts(run, case_ids) if isinstance(a, Attempt)]
        if any(case.provenance.get("metadataExpiredAt") for case in cases) or any(
            attempt.facts.get("metadataExpiredAt") for attempt in attempts
        ):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        if len(cases) > 1000 or len(attempts) > 2000:
            raise Problem(409, "REPORT_LIMIT", "Run exceeds the admitted report bound")
        jobs = list(
            (
                await self.session.execute(
                    select(Job).where(
                        Job.workspace_id == scope.workspace_id,
                        Job.has_run_id.is_(True),
                        Job.run_id_value == run_id,
                        *([Job.case_execution_id.in_(case_ids)] if case_ids is not None else []),
                    )
                )
            ).scalars()
        )
        jobs_by_id = {job.id: job for job in jobs}
        if authorities is None:
            authorities = await report_authorities(
                self.session,
                scope.workspace_id,
                {
                    (a.job_id, a.runtime_id): (
                        jobs_by_id[a.job_id].created_by,
                        jobs_by_id[a.job_id].requester_service_token_id,
                    )
                    for a in attempts
                },
            )
        cleanup_rows = list(
            (
                await self.session.execute(
                    select(Job).where(
                        Job.workspace_id == scope.workspace_id,
                        Job.kind == "CLEANUP",
                        Job.origin_attempt_id.in_([a.id for a in attempts]),
                    )
                )
            ).scalars()
        )
        cleanups: dict[str, list[dict[str, Any]]] = {}
        for cleanup in cleanup_rows:
            assert cleanup.origin_attempt_id
            cleanups.setdefault(cleanup.origin_attempt_id, []).append(
                {"id": cleanup.id, "state": cleanup.state, "outcome": cleanup.outcome}
            )
        projected: dict[str, list[dict[str, Any]]] = {case.id: [] for case in cases}
        execution_gates, current_gates = [], []
        for attempt in attempts:
            at_execution = gate(attempt.outcome, attempt.execution_provenance)
            current = current_gate(attempt, authorities[(attempt.job_id, attempt.runtime_id)])
            execution_gates.append(at_execution)
            current_gates.append(current)
            facts = {
                k: v
                for k, v in attempt.facts.items()
                if k
                in {
                    "outcome",
                    "business",
                    "cleanup",
                    "evidence",
                    "errorCode",
                    "retryReasonCode",
                    "diagnostics",
                    "processStopped",
                    "processStopScope",
                }
            }
            case_id = jobs_by_id[attempt.job_id].case_execution_id
            assert case_id is not None
            projected[case_id].append(
                {
                    "id": attempt.id,
                    "attemptNo": attempt.attempt_no,
                    "runtimeId": attempt.runtime_id,
                    "phase": attempt.phase,
                    "outcome": attempt.outcome,
                    "facts": facts,
                    "createdAt": stamp(attempt.created_at),
                    "activatedAt": stamp(attempt.activated_at) if attempt.activated_at else None,
                    "finishedAt": stamp(attempt.finished_at) if attempt.finished_at else None,
                    "lastSequence": attempt.last_sequence,
                    "provenance": attempt.execution_provenance,
                    "gateAtExecution": at_execution,
                    "gateNow": current,
                    "compensations": cleanups.get(attempt.id, []),
                }
            )

        return {
            "run": run_dto(run),
            "cases": [
                {
                    "id": case.id,
                    "caseVersionId": case.case_version_id,
                    "state": case.state,
                    "outcome": case.outcome,
                    "provenance": case.provenance,
                    "attempts": sorted(projected[case.id], key=lambda a: a["attemptNo"]),
                }
                for case in cases
            ],
            "gateAtExecution": _combined_gate(run, execution_gates),
            "gateNow": _combined_gate(run, current_gates),
            "statistics": {
                "caseCount": len(cases),
                "firstPassCount": sum(
                    any(a["attemptNo"] == 1 and a["outcome"] == "PASSED" for a in projected[c.id])
                    for c in cases
                ),
                "retryPassCount": sum(
                    any(a["attemptNo"] == 2 and a["outcome"] == "PASSED" for a in projected[c.id])
                    for c in cases
                ),
                "infrastructureErrorCount": sum(a.outcome == "ERROR" for a in attempts),
            },
        }

    async def attempt(self, scope: WorkspaceScope, attempt_id: str) -> Attempt:
        """按 ID 加载 Attempt，并校验 Workspace 归属关系，ReportService.attempt 遵守本文件边界。attempt
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        await WorkspaceRepository(self.session, scope).authorize(self.employee())
        attempt = await self.session.get(Attempt, attempt_id)
        if not attempt or attempt.workspace_id != scope.workspace_id:
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
        if attempt.facts.get("metadataExpiredAt"):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        return attempt

    async def secrets(self, attempt: Attempt) -> tuple[set[str], bool]:
        """收集 Attempt 相关密钥材料集合，供后续 redact 使用，ReportService.secrets 遵守本文件边界。secrets
        触及凭证材料：管理面不得回传明文，日志与审计只能保留摘要或引用标识。

        secrets 处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
        """
        snapshot = await self.session.get(Artifact, (attempt.workspace_id, attempt.snapshot_hash))
        if (
            not snapshot
            or snapshot.content is None
            or snapshot.expired_at
            or snapshot.size_bytes != len(snapshot.content)
            or sha256(snapshot.content).hexdigest() != snapshot.sha256
        ):
            return set(), False
        secrets: set[str] = set()

        def collect(value: Any) -> None:
            if isinstance(value, str) and value:
                secrets.add(value)
            elif isinstance(value, list):
                for v in value:
                    collect(v)
            elif isinstance(value, dict):
                for v in value.values():
                    collect(v)

        try:
            pins = json.loads(snapshot.content).get("secretVersions", [])
            ring = configured_keyring(self.settings)
            for pin in pins:
                row = await self.session.get(SecretVersion, pin["versionId"])
                if (
                    not row
                    or row.workspace_id != attempt.workspace_id
                    or row.secret_ref != pin["secretRef"]
                ):
                    return set(), False
                collect(
                    ring.decrypt(
                        row.workspace_id,
                        row.secret_ref,
                        row.id,
                        EncryptedValue(row.key_id, row.nonce, row.ciphertext),
                    )
                )
        except (ValueError, KeyError, InvalidTag):
            return set(), False
        return secrets, True

    async def events(
        self,
        scope: WorkspaceScope,
        attempt_id: str,
        after: int,
        limit: int = 100,
        byte_budget: int = 1024 * 1024,
        *,
        offline_source: bool | None = None,
    ) -> dict[str, Any]:
        """分页或游标读取事件并脱敏，供报告流式展示，ReportService.events 遵守本文件边界，失败返回稳定 Problem。events
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载

        Trace。
        """
        offline = (
            await self.session.get(OfflineAttempt, attempt_id)
            if offline_source is not False
            else None
        )
        if offline and offline.workspace_id == scope.workspace_id:
            await WorkspaceRepository(self.session, scope).authorize(self.employee())
            if offline.facts.get("metadataExpiredAt"):
                raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
            rows = offline.document["events"][after : after + limit + 1]
            offline_items: list[dict[str, Any]] = []
            total = 0
            for event in rows[:limit]:
                # 服务端无法获知离线本地库的凭据值，导入历史通过授权与保留期检查后只投影白名单内的结构事实，
                # 显式标记 valuesAvailable=False，返回时使用服务端保存的离线 Attempt ID。
                payload = {
                    k: v
                    for k, v in event["payload"].items()
                    if k
                    in {
                        "status",
                        "durationMs",
                        "severity",
                        "cleanupStatus",
                        "outcome",
                        "observerId",
                        "code",
                    }
                }
                item = {
                    **event,
                    "attemptId": offline.id,
                    "payload": payload,
                    "valuesAvailable": False,
                }
                size = len(canonical_bytes(item))
                if offline_items and total + size > byte_budget:
                    break
                offline_items.append(item)
                total += size
            return {
                "items": offline_items,
                "nextSequence": offline_items[-1]["sequence"] if offline_items else after,
                "hasMore": len(rows) > len(offline_items),
            }
        if offline_source is True:
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
        attempt = await self.attempt(scope, attempt_id)
        rows = list(
            (
                await self.session.execute(
                    select(AttemptEvent)
                    .where(AttemptEvent.attempt_id == attempt.id, AttemptEvent.sequence > after)
                    .order_by(AttemptEvent.sequence)
                    .limit(limit + 1)
                )
            ).scalars()
        )
        secrets, available = await self.secrets(attempt)
        items: list[dict[str, Any]] = []
        total_bytes = 0
        for row in rows[:limit]:
            e = row.document
            payload = e["payload"]
            if e["type"] in {"LOG", "ARTIFACT_CREATED", "VARIABLE_EXTRACTED"}:
                payload = {"withheld": True}
            elif not available:
                payload = {
                    k: v
                    for k, v in payload.items()
                    if k in {"status", "durationMs", "severity", "cleanupStatus", "outcome"}
                    or (k == "browserVersion" and e["type"] == "ATTEMPT_STARTED")
                }
            elif e["type"] == "ASSERTION_RESULT":
                payload = {
                    **payload,
                    "expected": redact(payload["expected"], secrets),
                    "actual": {
                        **payload["actual"],
                        **(
                            {"value": redact(payload["actual"]["value"], secrets)}
                            if "value" in payload["actual"]
                            else {}
                        ),
                    },
                }
            # 断言的 expected 和存在时的 actual.value 是 JsonValue，可能含响应选定的动态键，须先脱敏。
            # 事件信封、payload 和 ActualValue 的外层键由协议定义，处理外层时保留原键。
            item = redact(
                {**e, "payload": payload, "valuesAvailable": available},
                secrets,
                dynamic_keys=False,
            )
            authentication = e["payload"].get("authentication")
            if (
                e["type"] == "ATTEMPT_FINISHED"
                and authentication
                and not validate_schema("BrowserSsoResultV1", authentication)
            ):
                # 认证阶段、结果、错误码和耗时均为有界协议值，不依赖凭据可读，也不受凭据碰巧等于枚举值的影响。
                item["payload"]["authentication"] = authentication
            size = len(canonical_bytes(item))
            if items and total_bytes + size > byte_budget:
                break
            items.append(item)
            total_bytes += size
        return {
            "items": items,
            "nextSequence": items[-1]["sequence"] if items else after,
            "hasMore": len(rows) > len(items),
        }

    async def artifacts(self, scope: WorkspaceScope, attempt_id: str, page: Page) -> dict[str, Any]:
        """按尝试与不可变清单限定授权的证据，先在数据库过滤可列举内容，再读取计数和当前页。"""
        offline = await self.session.scalar(
            select(OfflineAttempt.id).where(
                OfflineAttempt.workspace_id == scope.workspace_id, OfflineAttempt.id == attempt_id
            )
        )
        if offline is not None:
            await WorkspaceRepository(self.session, scope).authorize(self.employee())
            expired = await self.session.scalar(
                select(OfflineAttempt.facts["metadataExpiredAt"].as_string()).where(
                    OfflineAttempt.id == attempt_id
                )
            )
            if expired is not None:
                raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
            upload = OfflineImportUpload
            kind = upload.kind
            # JSON_CONTAINS 对同一个数组元素验证路径、摘要、长度和种类，排除提交后上传的其他文件。
            declared = func.json_object(
                "path",
                upload.path,
                "sha256",
                upload.sha256,
                "sizeBytes",
                upload.size_bytes,
                "kind",
                upload.kind,
            )
            query = (
                select(
                    upload.id,
                    upload.sha256,
                    upload.size_bytes,
                    kind,
                    upload.expired_at,
                    Artifact.expired_at,
                )
                .join(
                    Artifact,
                    (Artifact.workspace_id == upload.workspace_id)
                    & (Artifact.sha256 == upload.sha256),
                )
                .join(
                    OfflineImport,
                    (OfflineImport.workspace_id == upload.workspace_id)
                    & (OfflineImport.bundle_id == upload.bundle_id)
                    & (OfflineImport.local_run_id == upload.local_run_id),
                )
                .join(
                    OfflineAttempt,
                    (OfflineAttempt.import_id == OfflineImport.id)
                    & (OfflineAttempt.local_attempt_id == upload.local_attempt_id),
                )
                .where(
                    OfflineAttempt.id == attempt_id,
                    upload.workspace_id == scope.workspace_id,
                    upload.state == "COMPLETE",
                    func.json_contains(OfflineAttempt.document, declared, "$.artifacts"),
                )
            )
            ordered = query.order_by(upload.id)
            searchable = (upload.id, upload.sha256, kind)
        else:
            await self.attempt(scope, attempt_id)
            online_kind = AttemptUpload.metadata_json["kind"].as_string()
            ordered = (
                select(
                    AttemptUpload.id,
                    AttemptUpload.sha256,
                    AttemptUpload.size_bytes,
                    online_kind,
                    AttemptUpload.expired_at,
                    Artifact.expired_at,
                )
                .join(
                    Artifact,
                    (Artifact.workspace_id == AttemptUpload.workspace_id)
                    & (Artifact.sha256 == AttemptUpload.sha256),
                )
                .where(
                    AttemptUpload.workspace_id == scope.workspace_id,
                    AttemptUpload.attempt_id == attempt_id,
                    AttemptUpload.complete.is_(True),
                )
                .order_by(AttemptUpload.id)
            )
            searchable = (AttemptUpload.id, AttemptUpload.sha256, online_kind)
        rows, total = await page.rows(self.session, ordered, *searchable)
        return page.result(
            [
                {
                    "id": uid,
                    "attemptId": attempt_id,
                    "sha256": sha,
                    "sizeBytes": size,
                    "kind": kind_value,
                    "sensitivity": "CREDENTIAL_RESTRICTED",
                    "state": "EXPIRED" if upload_expiry or artifact_expiry else "AVAILABLE",
                }
                for uid, sha, size, kind_value, upload_expiry, artifact_expiry in rows
            ],
            total,
        )

    async def audit(self, scope: WorkspaceScope, page: Page) -> dict[str, Any]:
        """读取 Workspace 审计日志页，支持搜索与直接定位指定页，ReportService.audit 遵守本文件边界。audit
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，避免越权下载 Trace。
        """
        await WorkspaceRepository(self.session, scope).authorize(self.employee())
        query = (
            select(AuditLog)
            .where(
                AuditLog.has_workspace_id.is_(True),
                AuditLog.workspace_id_value == scope.workspace_id,
            )
            .order_by(AuditLog.id)
        )
        rows, total = await page.rows(
            self.session, query, AuditLog.action, AuditLog.actor_id, AuditLog.target_id
        )
        return page.result(
            [
                {
                    "id": r.id,
                    "actorId": r.actor_id,
                    "targetId": r.target_id,
                    "action": r.action,
                    "createdAt": stamp(r.created_at),
                }
                for (r,) in rows
            ],
            total,
        )

    async def display(self, scope: WorkspaceScope, run_id: str, attempt_id: str) -> dict[str, Any]:
        """构建单 Attempt 展示载荷，含归约后的步骤断言树，ReportService.display 遵守本文件边界，失败返回稳定 Problem。
        display 处理报告或证据访问：原始制品与结构化报告权限需分开校验，

        避免越权下载 Trace。
        """
        run = await self.run(scope, run_id)
        return await self._attempt_display(scope, run, attempt_id)

    async def _attempt_display(
        self, scope: WorkspaceScope, run: Run, attempt_id: str, *, check_report: bool = False
    ) -> dict[str, Any]:
        """在查询展示元数据前先确认尝试属于目标 Run，再检查保留期与相关报告范围，离线导入使用受限投影。"""
        from ..repositories.resource import ResourceRepository

        self.employee()
        if run.source == "OFFLINE_IMPORT":
            offline = await self.session.get(OfflineAttempt, attempt_id)
            if not offline or offline.workspace_id != scope.workspace_id:
                raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
            imported = await self.session.get(OfflineImport, offline.import_id)
            if (
                not imported
                or imported.workspace_id != scope.workspace_id
                or imported.run_id != run.id
            ):
                raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in Run")
            if check_report:
                await self._checked_report_queries(scope, run)
            if offline.facts.get("metadataExpiredAt"):
                raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
            environment = imported.declared["actualEnvironment"]
            return {
                "display": None,
                "metadataStatus": "REDACTED",
                "environment": {
                    k: v
                    for k, v in environment.items()
                    if k in {"baseURL", "apiBaseURL", "locale", "timezone"}
                },
            }
        attempt = await self.session.get(Attempt, attempt_id)
        if not attempt or attempt.workspace_id != scope.workspace_id:
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found")
        job = await self.session.get(Job, attempt.job_id)
        if (
            not job
            or job.workspace_id != scope.workspace_id
            or job.run_id != run.id
            or job.kind != "TEST"
        ):
            raise Problem(404, "ATTEMPT_NOT_FOUND", "Attempt not found in this Run")
        if check_report:
            await self._checked_report_queries(scope, run)
        if attempt.facts.get("metadataExpiredAt"):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        repo = ResourceRepository(self.session, scope)
        snapshot = json.loads((await repo.artifact(attempt.snapshot_hash)).content)
        secrets, available = await self.secrets(attempt)
        environment = {k: snapshot[k] for k in ["browser", "environmentVersionId"] if k in snapshot}
        environment.update(
            {
                k: v
                for k, v in snapshot.get("environment", {}).items()
                if k in {"baseURL", "apiBaseURL", "locale", "timezone"}
            }
        )
        result: dict[str, Any] = {
            "display": None,
            "metadataStatus": "ABSENT",
            "environment": redact(environment, secrets, dynamic_keys=False) if available else {},
        }
        if not available:
            result["metadataStatus"] = "REDACTED"
            return result
        manifest = json.loads((await repo.artifact(attempt.manifest_hash)).content)
        if not manifest.get("compiledBundleSha256"):
            return result
        bundle = json.loads((await repo.artifact(manifest["compiledBundleSha256"])).content)
        member = next(
            (f for f in bundle["files"] if f["path"] == "metadata/report-display.json"), None
        )
        if not member:
            return result
        artifact = await repo.artifact(member["sha256"])
        if artifact.size_bytes != member["sizeBytes"]:
            raise Problem(409, "INVALID_ARTIFACT", "Report display size differs from descriptor")
        display = json.loads(artifact.content)
        if validate_schema("ReportDisplayV1", display) or len(
            {c["caseVersionId"] for c in display["cases"]}
        ) != len(display["cases"]):
            raise Problem(409, "INVALID_REPORT_DISPLAY", "Report display metadata is invalid")
        selected = next(
            (c for c in display["cases"] if c["caseVersionId"] == manifest["caseVersionId"]), None
        )
        expected_member = next(
            (f for f in bundle["files"] if f["path"] == "metadata/expected-plans.json"), None
        )
        if not selected or not expected_member:
            raise Problem(409, "INVALID_REPORT_DISPLAY", "Report case metadata is missing")
        expected = json.loads((await repo.artifact(expected_member["sha256"])).content)
        plan = next(
            (c for c in expected["cases"] if c["caseVersionId"] == selected["caseVersionId"]), None
        )
        steps = selected["steps"]
        if (
            not plan
            or len({s["id"] for s in steps}) != len(steps)
            or len(steps) != len(plan["steps"])
        ):
            raise Problem(409, "INVALID_REPORT_DISPLAY", "Report steps differ from expected plan")
        for actual, planned in zip(steps, plan["steps"], strict=True):
            if (
                any(actual.get(k) != planned.get(k) for k in ["id", "order", "parentId", "phase"])
                or len({a["id"] for a in actual["assertions"]}) != len(actual["assertions"])
                or {a["id"] for a in actual["assertions"]}
                != {a["id"] for a in planned["assertions"]}
                or [o["id"] for o in actual["observers"]] != planned["observers"]
            ):
                raise Problem(
                    409, "INVALID_REPORT_DISPLAY", "Report labels do not match expected execution"
                )
        projected = redact(selected, secrets, dynamic_keys=False)
        if validate_schema("ReportDisplayV1", {"schemaVersion": "1.0", "cases": [projected]}):
            return {**result, "metadataStatus": "REDACTED"}
        return {**result, "display": projected, "metadataStatus": "AVAILABLE"}

    async def attempt_failure_page(
        self, scope: WorkspaceScope, run_id: str, attempt_id: str, after: int = 0
    ) -> dict[str, Any]:
        """在当前授权范围内按序读取一批尝试事件，仅返回失败步骤或断言，并用可用的编译元数据补充标签。"""
        run = await self.run(scope, run_id)
        metadata = await self._attempt_display(scope, run, attempt_id, check_report=True)
        history = await self.events(
            scope, attempt_id, after, limit=20, offline_source=run.source == "OFFLINE_IMPORT"
        )
        steps = {step["id"]: step for step in (metadata["display"] or {}).get("steps", [])}
        failures = []
        for event in history["items"]:
            event_type = event["type"]
            payload = event["payload"]
            status = payload.get("status")
            if event_type not in {"STEP_FINISHED", "ASSERTION_RESULT"} or status not in {
                "FAILED",
                "ERROR",
            }:
                continue
            failure = {"sequence": event["sequence"], "type": event_type, "status": status}
            for field in ("stepId", "assertionId"):
                if field in event and not validate_schema("Key", event[field]):
                    failure[field] = event[field]
            if payload.get("severity") in {"BLOCK", "CONTINUE_FAIL", "WARN"}:
                failure["severity"] = payload["severity"]
            if (step := steps.get(failure.get("stepId"))) is not None:
                failure["stepAction"] = step["action"]
                assertion = next(
                    (a for a in step["assertions"] if a["id"] == failure.get("assertionId")), None
                )
                if assertion is not None:
                    failure["assertionType"] = assertion["type"]
                    if "operator" in assertion:
                        failure["assertionOperator"] = assertion["operator"]
            failures.append(failure)
        return {
            "attemptId": attempt_id,
            "metadataStatus": metadata["metadataStatus"],
            "failureEvents": failures,
            "nextSequence": history["nextSequence"],
            "hasMore": history["hasMore"],
        }

    async def offline_report(
        self, scope: WorkspaceScope, run: Run, *, case_ids: list[str] | None = None
    ) -> dict[str, Any]:
        """为离线导入 Run 生成保守门禁下的只读报告，ReportService.offline_report 遵守本文件边界。offline_report
        处理报告或证据访问：原始制品与结构化报告权限需分开校验，

        避免越权下载 Trace。
        """
        imported = (
            await self.session.execute(
                select(OfflineImport).where(
                    OfflineImport.workspace_id == scope.workspace_id, OfflineImport.run_id == run.id
                )
            )
        ).scalar_one()
        cases = list(
            (
                await self.session.execute(
                    select(CaseExecution)
                    .where(
                        CaseExecution.workspace_id == scope.workspace_id,
                        CaseExecution.run_id == run.id,
                        *([CaseExecution.id.in_(case_ids)] if case_ids is not None else []),
                    )
                    .order_by(CaseExecution.id)
                )
            ).scalars()
        )
        attempts = list(
            (
                await self.session.execute(
                    select(OfflineAttempt).where(
                        OfflineAttempt.workspace_id == scope.workspace_id,
                        OfflineAttempt.import_id == imported.id,
                        *(
                            [OfflineAttempt.case_execution_id.in_(case_ids)]
                            if case_ids is not None
                            else []
                        ),
                    )
                )
            ).scalars()
        )
        if any(case.provenance.get("metadataExpiredAt") for case in cases) or any(
            attempt.facts.get("metadataExpiredAt") for attempt in attempts
        ):
            raise Problem(410, "REPORT_EXPIRED", "Report metadata retention has expired")
        blocked = {"passed": False, "reasons": ["OFFLINE_IMPORT", "RESULT_AUTHENTICITY_UNVERIFIED"]}
        projected = []
        for case in cases:
            rows = [a for a in attempts if a.case_execution_id == case.id]
            projected.append(
                {
                    "id": case.id,
                    "caseVersionId": case.case_version_id,
                    "state": case.state,
                    "outcome": case.outcome,
                    "provenance": case.provenance,
                    "attempts": [
                        {
                            "id": a.id,
                            "attemptNo": a.attempt_no,
                            "runtimeId": None,
                            "phase": "FINISHED",
                            "outcome": a.outcome,
                            "facts": a.facts,
                            "createdAt": stamp(imported.created_at),
                            "activatedAt": None,
                            "finishedAt": stamp(imported.created_at),
                            "lastSequence": a.document["lastSequence"],
                            "provenance": {
                                "source": "OFFLINE_IMPORT",
                                "declared": imported.declared,
                                "verified": imported.verified,
                            },
                            "gateAtExecution": blocked,
                            "gateNow": blocked,
                            "compensations": [],
                        }
                        for a in sorted(rows, key=lambda a: a.attempt_no)
                    ],
                }
            )
        return {
            "run": run_dto(run),
            "cases": projected,
            "gateAtExecution": blocked,
            "gateNow": blocked,
            "statistics": {
                "caseCount": len(cases),
                "firstPassCount": sum(
                    a.attempt_no == 1 and a.outcome == "PASSED" for a in attempts
                ),
                "retryPassCount": sum(
                    a.attempt_no == 2 and a.outcome == "PASSED" for a in attempts
                ),
                "infrastructureErrorCount": sum(a.outcome == "ERROR" for a in attempts),
            },
        }
