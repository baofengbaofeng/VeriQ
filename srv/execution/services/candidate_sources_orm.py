"""在现行领取事务内核验已排队测试的冻结来源，历史候选在任何新设备租约产生前生成独立联网投影。"""

import json
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from django.db.models import CharField
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.core.contracts import asset_source_hash, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.execution.models import CaseExecutionRow, JobRow, RunRow
from srv.execution.services.compilation_provenance import validation_origin_matches
from srv.reports.artifact_orm import read_native_artifact, store_native_artifact
from srv.resources.datasets.services import connected_datasets
from srv.resources.datasets.services.connected_datasets import (
    checksum,
    historical_dataset_source,
    pending_validation,
    project_execution,
    project_source,
    revalidation_group,
    revalidation_key,
)
from srv.resources.models import ValidationReceiptRow


@dataclass(frozen=True)
class CandidateSources:
    """限定同一工作区的数据库读取和制品写入，异常只影响调用方为当前候选建立的独立事务保存点。"""

    alias: str
    actor: str
    workspace_id: str

    def frozen(self, digest: str, schema: str | None = None) -> dict[str, Any]:
        """验证不可变制品的字节、JSON 对象及可选结构，解码异常进入永久溯源错误，保留连接的原始失败。"""
        artifact = read_native_artifact(self.alias, self.workspace_id, digest)
        try:
            data = json.loads(artifact.content)
            canonical_bytes(data)
            if not isinstance(data, dict) or (schema and validate_schema(schema, data)):
                raise ValueError
        except (ValueError, RecursionError):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid frozen document") from None
        return data

    def store(self, data: bytes) -> str:
        """在当前候选所在的工作区按固定字节写入联网投影，生成的内容摘要能用于作业和尝试的冻结关联。"""
        return store_native_artifact(self.alias, self.workspace_id, data, self.actor)

    def job(self, job_id: str) -> JobRow:
        """按当前工作区与业务编号查找冻结依赖，跨空间或缺失作业使用同一错误，禁止根据编号取得其他作业。"""
        row = (
            JobRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job_id)
            .first()
        )
        if row is None:
            raise Problem(404, "JOB_NOT_FOUND", "Job not found")
        return row

    def case(self, job: JobRow) -> CaseExecutionRow | None:
        """从当前工作区按明确的用例关联定位原始快照，没有冻结用例的作业不会读取任何其他用例作为替代。"""
        if not job.has_case_execution_id:
            return None
        return (
            CaseExecutionRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job.case_execution_id)
            .first()
        )

    def run(self, job: JobRow) -> RunRow | None:
        """只读取当前作业所属空间中的可选 Run，保留无运行的清理或校验任务与既有运行的不同生命周期。"""
        if not job.has_run_id:
            return None
        return (
            RunRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, business_id=job.run_id)
            .first()
        )

    def receipt(self, job_id: str) -> ValidationReceiptRow | None:
        """按当前工作区与验证作业读取唯一回执，调用方还必须校验原资源、编译来源和冻结快照的内容摘要。"""
        return (
            ValidationReceiptRow.objects.using(self.alias)
            .filter(workspace_id=self.workspace_id, job_id=job_id)
            .first()
        )

    def _legacy_source(self, job: JobRow) -> dict[str, Any] | None:
        """旧任务未携带能力标记时检查服务器保留的原始源，避免升级前派发的租约继续从普通附件入口下载完整数据正文。"""
        if job.kind not in {"TEST", "VALIDATE"} or job.required_capabilities.get(
            "connectedDatasets"
        ):
            return None
        digest = job.snapshot_hash
        if job.kind == "TEST":
            case = self.case(job)
            if not case or case.workspace_id != self.workspace_id:
                raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing original case")
            digest = case.source_snapshot_hash
        return historical_dataset_source(self.frozen(digest))

    def _verify_redirect(
        self,
        job: JobRow,
        original: JobRow,
        source: dict[str, Any],
        *,
        pending: str | None = None,
        compiled: str | None = None,
    ) -> None:
        """旧调度器在有容量前可能已经写入最终包；用原验证、组键和投影清单查证替代关系，包摘要只用于选择候选。"""
        invalid = Problem(
            409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical validation redirect"
        )
        run = self.run(job)
        if not run or run.workspace_id != job.workspace_id:
            raise invalid
        # 同一旧验证以后可被新设备接手，领用时追加的 HTTP 能力不会改变静态代次写入的键或验证来源。
        group = revalidation_group(
            original.business_id,
            job.initiator_user_id,
            (job.requester_service_token_id or None),
            (run.plan_id or None),
            {},
        )
        manifest = self.frozen(original.manifest_hash, "ValidateJobManifestV1")
        projected = checksum(project_source(source))
        if (
            manifest["jobId"] != original.business_id
            or manifest["workspaceId"] != job.workspace_id
            or manifest["resourceId"] != original.subject_id
            or manifest["sourceHash"] != source["sourceHash"]
            or manifest["engineVersion"] != source["engineVersion"]
            or manifest["snapshotSha256"] not in (original.snapshot_hash, projected)
        ):
            raise invalid
        candidates: Iterable[JobRow]
        if pending is not None:
            candidates = [self.job(pending)]
        else:
            receipts = ValidationReceiptRow.objects.using(self.alias).filter(
                workspace_id=self.workspace_id,
                resource_id=original.subject_id,
                revision=manifest["revision"],
                source_hash=source["sourceHash"],
                engine_version=source["engineVersion"],
                compiled_bundle_sha256=compiled,
            )
            jobs = (
                JobRow.objects.using(self.alias)
                .filter(
                    workspace_id=self.workspace_id,
                    subject_id=original.subject_id,
                    snapshot_hash=original.snapshot_hash,
                    has_outcome=True,
                    outcome_value="PASSED",
                    business_id__in=receipts.values("job_id"),
                )
                .alias(
                    source_group=Cast(
                        KeyTextTransform("revalidationGroup", "required_capabilities"), CharField()
                    )
                )
                .filter(source_group=group)
            )
            candidates = (
                linked
                for linked in jobs.iterator()
                if validation_origin_matches(linked, receipts.get(job_id=linked.business_id))
            )
        for linked in candidates:
            caps = linked.required_capabilities
            if not isinstance(caps, dict):
                continue
            generation = caps.get("revalidationGeneration")
            if (
                linked.kind != "VALIDATE"
                or linked.subject_id != original.subject_id
                or linked.snapshot_hash != original.snapshot_hash
                or linked.initiator_user_id != job.initiator_user_id
                or linked.requester_service_token_id != job.requester_service_token_id
                or caps.get("publishedValidationJobId") != original.business_id
                or caps.get("engineVersion") != source["engineVersion"]
                or caps.get("connectedDatasets") != "2.0"
                or caps.get("compileAssets") is not True
                or caps.get("revalidationPlanId")
                != (run.plan_id if job.has_requester_service_token_id and run.has_plan_id else None)
                or caps.get("revalidationGroup") != group
                or type(generation) is not int
                or generation < 0
                or not linked.has_validation_key
                or linked.validation_key != revalidation_key(group, generation)
            ):
                continue
            expected = {**manifest, "jobId": linked.business_id, "snapshotSha256": projected}
            if linked.manifest_hash == checksum(expected):
                self.frozen(linked.manifest_hash, "ValidateJobManifestV1")
                if compiled is not None:
                    bundle = self.frozen(compiled, "CompiledAssetBundle")
                    retained = {k: v for k, v in source.items() if k != "validationTarget"}
                    members = [
                        f["sha256"]
                        for f in bundle["files"]
                        if f["path"] == "source/asset-snapshot.json"
                    ]
                    if (
                        bundle["sourceHash"] != source["sourceHash"]
                        or bundle["engineVersion"] != source["engineVersion"]
                        or members != [checksum(project_source(retained))]
                    ):
                        raise invalid
                return
        raise invalid

    def _historical_test_validation(
        self,
        job: JobRow,
        source: dict[str, Any],
        subject: dict[str, Any],
        manifest: dict[str, Any],
        expected: dict[str, Any],
    ) -> str:
        """历史测试清单只能是已编译或等待原验证的两种形状；逐项绑定用例、运行、原快照与回执，再允许写入新投影。"""
        invalid = Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical test assignment")
        case = self.case(job)
        if (
            not case
            or case.workspace_id != job.workspace_id
            or case.run_id != job.run_id
            or case.business_id != job.subject_id
            or subject["workspaceId"] != job.workspace_id
            or subject["runId"] != case.run_id
            or subject["caseExecutionId"] != case.business_id
            or subject["caseVersionId"] != case.case_version_id
            or case.case_version_id not in source["entryCaseVersionIds"]
            or subject["assetSourceHash"] != source["sourceHash"]
            or not isinstance(case.provenance, dict)
        ):
            raise invalid
        validation_id = case.provenance.get("validationJobId")
        if not isinstance(validation_id, str) or validate_schema("Id", validation_id):
            raise invalid
        expected = {
            **expected,
            "caseExecutionId": case.business_id,
            "caseVersionId": case.case_version_id,
            "executionSnapshotSha256": job.snapshot_hash,
        }
        pending = pending_validation(job)
        redirected = pending is not None and pending != validation_id
        if pending is not None:
            if manifest != {**expected, "pendingValidationJobId": validation_id} or (
                redirected and subject["schemaVersion"] != "2.0"
            ):
                raise invalid
        elif validate_schema("TestJobManifestV1", manifest) or any(
            manifest.get(k) != v for k, v in expected.items()
        ):
            raise invalid
        validation = self.job(validation_id)
        if validation.kind != "VALIDATE" or validation.snapshot_hash != case.source_snapshot_hash:
            raise invalid
        if pending is None or redirected:
            receipt = self.receipt(validation_id)
            if (
                not receipt
                or not validation_origin_matches(validation, receipt)
                or receipt.source_hash != source["sourceHash"]
                or receipt.engine_version != source["engineVersion"]
            ):
                raise invalid
            if redirected:
                self._verify_redirect(job, validation, source, pending=pending)
            elif receipt.compiled_bundle_sha256 != manifest["compiledBundleSha256"]:
                if subject["schemaVersion"] != "2.0":
                    raise invalid
                self._verify_redirect(
                    job, validation, source, compiled=manifest["compiledBundleSha256"]
                )
        return validation_id

    def upgrade_queued(self, job: JobRow) -> bool:
        """已排队的历史任务只在任何新租约产生之前更换传输投影；原始验证源和既有尝试的不可变清单始终保留。"""
        if job.required_capabilities.get("connectedDatasets") and not job.required_capabilities.get(
            "httpDatasets"
        ):
            # 早期 V2 任务只记录静态通道能力。原始闭包可辨认当时尚未投入执行的 HTTP 定义，避免旧设备抢先取得租约。
            digest = job.snapshot_hash
            if job.kind == "TEST":
                case = self.case(job)
                if not case or case.workspace_id != self.workspace_id:
                    raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Missing frozen case")
                digest = case.source_snapshot_hash
            if job.kind in {"VALIDATE", "TEST"}:
                retained = self.frozen(digest)
                if needed := connected_datasets.http_capabilities(retained):
                    caps = {**job.required_capabilities, **needed}
                    if job.kind == "TEST":
                        if (
                            validate_schema("AssetSnapshotV1", retained)
                            or retained["workspaceId"] != job.workspace_id
                            or retained["engineVersion"] != caps.get("engineVersion")
                            or asset_source_hash(retained) != retained["sourceHash"]
                        ):
                            raise Problem(
                                409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical source"
                            )
                        manifest = self.frozen(job.manifest_hash)
                        subject = self.frozen(job.snapshot_hash, "ConnectedExecutionSnapshotV2")
                        expected = {
                            "schemaVersion": "1.0",
                            "kind": job.kind,
                            "workspaceId": job.workspace_id,
                            "jobId": job.business_id,
                            "engineVersion": caps.get("engineVersion"),
                            "snapshotSha256": job.snapshot_hash,
                        }
                        dependency = self._historical_test_validation(
                            job, retained, subject, manifest, expected
                        )
                        if "validationJobId" not in caps:
                            caps["validationJobId"] = manifest["pendingValidationJobId"] = (
                                dependency
                            )
                            del manifest["compiledBundleSha256"]
                            job.manifest_hash = self.store(canonical_bytes(manifest))
                    job.required_capabilities = caps
            return False
        source = self._legacy_source(job)
        if not source:
            return False
        manifest = self.frozen(job.manifest_hash)
        expected = {
            "schemaVersion": "1.0",
            "kind": job.kind,
            "workspaceId": job.workspace_id,
            "jobId": job.business_id,
            "engineVersion": job.required_capabilities.get("engineVersion"),
            "snapshotSha256": job.snapshot_hash,
        }
        if (
            source["workspaceId"] != expected["workspaceId"]
            or source["engineVersion"] != expected["engineVersion"]
        ):
            raise Problem(409, "COMPILED_PROVENANCE_REQUIRED", "Historical source identity differs")
        caps = {
            **job.required_capabilities,
            "connectedDatasets": "2.0",
            **connected_datasets.http_capabilities(source),
        }
        if job.kind == "VALIDATE":
            target = source.get("validationTarget", {})
            expected.update(
                resourceId=job.subject_id,
                revision=target.get("revision"),
                sourceHash=source["sourceHash"],
            )
            if (
                validate_schema("ValidateJobManifestV1", manifest)
                or manifest != expected
                or target.get("resourceId") != job.subject_id
            ):
                raise Problem(
                    409, "COMPILED_PROVENANCE_REQUIRED", "Invalid historical validation assignment"
                )
            manifest["snapshotSha256"] = self.store(canonical_bytes(project_source(source)))
        else:
            subject = self.frozen(job.snapshot_hash, "ExecutionSnapshotV1")
            validation_id = self._historical_test_validation(
                job, source, subject, manifest, expected
            )
            projected = project_execution(subject, source)
            job.snapshot_hash = self.store(canonical_bytes(projected))
            manifest["executionSnapshotSha256"] = manifest["snapshotSha256"] = job.snapshot_hash
            manifest.pop("compiledBundleSha256", None)
            manifest["pendingValidationJobId"] = caps["validationJobId"] = validation_id
        job.manifest_hash = self.store(canonical_bytes(manifest))
        job.required_capabilities = caps
        return True
