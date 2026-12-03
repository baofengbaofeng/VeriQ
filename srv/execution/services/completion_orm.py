"""持安装写锁接受当前设备的事件和完成字节，以原租约、冻结作业和完整证据确定可重放的报告回执。"""

import json
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, cast
from uuid import uuid4

from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.execution.attempt_proof import CredentialProofTransport
from srv.execution.models import AttemptEventRow, AttemptRow, CaseExecutionRow, JobRow
from srv.execution.services.attempt_access_orm import AttemptAuthority, require_attempt_proof
from srv.execution.services.candidate_sources_orm import CandidateSources
from srv.execution.services.capacity_orm import release_attempt_capacity
from srv.execution.services.engines import ApprovedEngines
from srv.execution.services.process_stop import validate_process_stop_claim
from srv.execution.services.results import reduce_test, retry_is_safe
from srv.execution.services.settlement_orm import aggregate_job
from srv.persistence.django_orm import database_utc
from srv.reports.artifact_orm import read_native_artifact
from srv.reports.models import ArtifactRow, AttemptUploadRow
from srv.resources.datasets.services.connected_datasets import (
    project_protected_event_context,
    project_source,
    protected_event,
    protected_subject,
)
from srv.resources.models import ValidationReceiptRow


@dataclass(frozen=True)
class AttemptCompletionService:
    """使用已经核验的设备和派发对象，限制本轮制品、事件及报告的工作区和尝试范围，并保存原完成回执。"""

    alias: str
    actor: str
    settings: Settings
    authority: AttemptAuthority

    @property
    def sources(self) -> CandidateSources:
        """对冻结快照及新的重试制品固定工作区，所有制品继续使用已有摘要校验和不变的内容寻址。"""
        return CandidateSources(self.alias, self.actor, self.authority.workspace.business_id)

    def _artifact(self, digest: str) -> ArtifactRow:
        return read_native_artifact(self.alias, self.authority.workspace.business_id, digest)

    def _protected_context(self) -> dict[str, Any] | None:
        attempt, job = self.authority.attempt, self.authority.job
        if job.kind != "TEST":
            return None
        sources = self.sources
        subject = sources.frozen(attempt.snapshot_hash)
        if not protected_subject(subject):
            return None
        manifest = sources.frozen(attempt.manifest_hash)
        case = sources.case(job)
        if case is None or case.business_id != subject.get("caseExecutionId"):
            return project_protected_event_context(subject, manifest)
        return project_protected_event_context(
            subject,
            manifest,
            source=sources.frozen(case.source_snapshot_hash),
            workspace_id=case.workspace_id,
            case_version_id=case.case_version_id,
        )

    def events(self, events: list[dict[str, Any]]) -> dict[str, Any]:
        """在有效围栏下按序追加当前工作区事件，同一序号只有内容摘要完全一致才能作为幂等事件重放。"""
        attempt = self.authority.attempt
        attempt_id = attempt.business_id
        protected = self._protected_context()
        rows = AttemptEventRow.objects.using(self.alias).filter(
            workspace_id=attempt.workspace_id, attempt_id=attempt_id
        )
        previous_sequence = attempt.last_sequence
        for event in events:
            if event["attemptId"] != attempt_id or validate_schema("ExecutionEventV1", event):
                raise Problem(400, "INVALID_EVENT", "Event does not match assigned Attempt")
            if event["type"] == "ATTEMPT_FINISHED":
                payload = event["payload"]
                authentication = payload.get("authentication")
                browser_sso = protected is not None and protected["browserSso"]
                authentication_passed = authentication and authentication["outcome"] == "PASSED"
                # 认证结果只适用于冻结的 SSO 角色，通过的用例必须包含最终身份核验成功，不能省略认证证明。
                if (
                    (authentication is not None and not browser_sso)
                    or (authentication_passed and authentication["stage"] != "IDENTITY")
                    or (
                        browser_sso and payload["outcome"] == "PASSED" and not authentication_passed
                    )
                ):
                    raise Problem(
                        409, "INVALID_EVENT", "Authentication does not match assigned Attempt"
                    )
            if (protected is not None and not protected_event(protected, event)) or (
                protected is None
                and event["type"] == "ASSERTION_RESULT"
                and "sample" in event["payload"]
            ):
                raise Problem(
                    409,
                    "DATASET_EVIDENCE_FORBIDDEN",
                    "Protected event contains unapproved evidence",
                )
            if protected is not None and event["type"] == "ASSERTION_RESULT":
                source, _ = protected["sources"][event["stepId"], event["assertionId"]]
                event = {**event, "payload": {**event["payload"], "expectedSource": source}}
            digest = sha256(canonical_bytes(event)).hexdigest()
            existing = rows.filter(sequence=event["sequence"]).first()
            if existing:
                if existing.event_hash != digest:
                    raise Problem(409, "EVENT_CONFLICT", "Event replay differs")
                continue
            if event["sequence"] != attempt.last_sequence + 1:
                raise Problem(409, "EVENT_SEQUENCE", "Events must be contiguous")
            rows.create(
                attempt_id=attempt_id,
                workspace_id=attempt.workspace_id,
                sequence=event["sequence"],
                event_hash=digest,
                document=event,
                created_by=self.actor,
                updated_by=self.actor,
            )
            attempt.last_sequence = event["sequence"]
        if attempt.last_sequence != previous_sequence:
            attempt.updated_by = self.actor
            attempt.save(using=self.alias, update_fields=["last_sequence", "updated_by"])
        return {"acceptedThrough": attempt.last_sequence}

    def finish(self, proof: CredentialProofTransport, data: dict[str, Any]) -> dict[str, Any]:
        """相同完成摘要可回放已确认结果，新报告必须具备原租约、已落地的完成字节与符合冻结任务的执行证据。"""
        attempt, job = self.authority.attempt, self.authority.job
        runtime = self.authority.binding.runtime
        if attempt.finish_receipt:
            if attempt.finish_hash != data["manifestSha256"]:
                raise Problem(
                    409, "FINISH_CONFLICT", "Different manifest cannot overwrite completed Attempt"
                )
            return cast(dict[str, Any], attempt.finish_receipt)
        require_attempt_proof(self.alias, self.authority, proof)
        uploads = list(
            AttemptUploadRow.objects.using(self.alias)
            .filter(workspace_id=job.workspace_id, attempt_id=attempt.business_id, complete=True)
            .defer("content")
        )
        uploaded = {u.sha256: u for u in uploads}
        if data["manifestSha256"] not in uploaded:
            raise Problem(
                409, "COMPLETION_MANIFEST_REQUIRED", "Upload exact completion manifest bytes first"
            )
        manifest = json.loads((self._artifact(data["manifestSha256"])).content)
        if (
            validate_schema("CompletionManifestV1", manifest)
            or manifest["attemptId"] != attempt.business_id
            or manifest["jobManifestSha256"] != attempt.manifest_hash
            or manifest["kind"] != job.kind
            or data["kind"] != job.kind
            or manifest["cleanupStatus"] != data["cleanupStatus"]
        ):
            raise Problem(409, "INVALID_COMPLETION", "Completion does not match frozen assignment")
        # 完成清单先通过身份、租约和原始字节绑定后才校验范围，保证任何归约或发布回执都不会把错平台的正声明变成可释放的在
        # 线容量证明。
        validate_process_stop_claim(
            runtime.capabilities, manifest["processStopped"], manifest.get("processStopScope")
        )
        events = list(
            AttemptEventRow.objects.using(self.alias)
            .filter(workspace_id=job.workspace_id, attempt_id=attempt.business_id)
            .order_by("sequence")
            .values_list("document", flat=True)
        )
        evidence_complete = data["lastSequence"] == attempt.last_sequence
        matched_evidence: list[AttemptUploadRow] = []
        for entry in manifest["evidence"]:
            # 不同路径可共享相同字节，例如空编译元数据，但清单中的每个路径仍须匹配自身已完成的上传。
            # 摘要索引可用于核对闭包成员。证据须逐项匹配摘要、大小、敏感级别和文件名，并由 ARTIFACT_CREATED
            # 关联该上传 ID、kind 和完整文件项。任一匹配缺失会使证据不完整。
            matched = [
                upload
                for upload in uploads
                if upload.sha256 == entry["sha256"]
                and upload.size_bytes == entry["sizeBytes"]
                and upload.metadata_json["sensitivity"] == entry["sensitivity"]
                and upload.metadata_json["filename"] == entry["path"]
                and any(
                    e["type"] == "ARTIFACT_CREATED"
                    and e["payload"]["artifactId"] == upload.business_id
                    and e["payload"]["kind"] == upload.metadata_json["kind"]
                    and e["payload"]["file"] == entry
                    for e in events
                )
            ]
            if matched:
                matched_evidence.extend(matched)
            else:
                evidence_complete = False
        evidence_complete &= set(manifest["requiredEvidence"]) <= {
            e["sha256"] for e in manifest["evidence"]
        }
        safe_to_retry = False
        if job.kind == "VALIDATE":
            facts = self._validation(
                job,
                attempt,
                runtime.trust_status,
                manifest,
                uploaded,
                evidence_complete,
                matched_evidence,
            )
        elif job.kind == "TEST":
            assignment = json.loads((self._artifact(attempt.manifest_hash)).content)
            bundle = json.loads((self._artifact(assignment["compiledBundleSha256"])).content)
            metadata = next(
                (f for f in bundle["files"] if f["path"] == "metadata/expected-plans.json"), None
            )
            if (
                not metadata
                or metadata["sha256"] != manifest["expectedPlansSha256"]
                or manifest["caseVersionId"] != assignment["caseVersionId"]
            ):
                raise Problem(
                    409, "EXPECTED_PLAN_REQUIRED", "Completion must bind approved expected plan"
                )
            plans = json.loads((self._artifact(metadata["sha256"])).content)
            if validate_schema("ExpectedPlansV1", plans):
                raise Problem(409, "EXPECTED_PLAN_REQUIRED", "Expected plan is invalid")
            plan = next(
                (p for p in plans["cases"] if p["caseVersionId"] == assignment["caseVersionId"]),
                None,
            )
            if not plan:
                raise Problem(409, "EXPECTED_PLAN_REQUIRED", "Expected CASE is absent")
            safe_to_retry = retry_is_safe(
                plan.get("hasPotentialWrites"),
                manifest.get("retrySafety"),
                bool(job.required_capabilities.get("cleanupSnapshotSha256")),
                manifest["cleanupStatus"],
            )
            evidence_kinds = {u.metadata_json["kind"] for u in matched_evidence}
            required = set(plan["requiredEvidenceKinds"])
            if protected_subject(self.sources.frozen(attempt.snapshot_hash)):
                # 矩阵、命名依赖及认证模式取自冻结快照，设备声明不能把普通任务降级为仅需结构化证据。
                required.discard("TRACE")
                evidence_complete &= not evidence_kinds
            evidence_complete &= required <= evidence_kinds
            evidence_complete &= any(
                e["type"] == "ATTEMPT_STARTED"
                and e["payload"]["engineVersion"] == assignment["engineVersion"]
                and e["payload"]["sourceHash"] == bundle["sourceHash"]
                for e in events
            )
            facts = reduce_test(
                plan,
                events,
                manifest,
                evidence_complete=evidence_complete,
                cancel_requested=job.state == "CANCEL_REQUESTED",
            )
        else:
            assignment = json.loads((self._artifact(attempt.manifest_hash)).content)
            if (
                manifest["fixtureVersionId"] != assignment["fixtureVersionId"]
                or manifest["namespace"] != assignment["namespace"]
            ):
                raise Problem(409, "INVALID_COMPLETION", "Cleanup namespace differs")
            status = manifest["cleanupStatus"]
            evidence_complete &= sum(e["type"] == "ATTEMPT_STARTED" for e in events) == 1
            evidence_complete &= sum(e["type"] == "ATTEMPT_FINISHED" for e in events) == 1
            evidence_complete &= any(
                e["type"] == "CLEANUP_RESULT" and e["payload"]["cleanupStatus"] == status
                for e in events
            )
            outcome = "PASSED" if status == "SUCCEEDED" and evidence_complete else "INCOMPLETE"
            facts = {
                "business": manifest["businessOutcome"],
                "cleanup": status,
                "evidence": "COMPLETE" if evidence_complete else "INCOMPLETE",
                "outcome": "ERROR" if status == "FAILED" else outcome,
            }
        # 各 kind 的归约器只裁定业务结果；停止布尔值与实际提供的范围单独保留，历史清单未声明范围时不得替它补造全后代或受
        # 控集合的保证。
        facts["processStopped"] = manifest["processStopped"]
        if "processStopScope" in manifest:
            facts["processStopScope"] = manifest["processStopScope"]
        was_cancelled = job.state == "CANCEL_REQUESTED"
        attempt.phase, attempt.outcome_value, attempt.has_outcome, attempt.facts = (
            "FINISHED",
            facts["outcome"],
            True,
            facts,
        )
        if not attempt.has_finished_at:
            attempt.finished_at_value, attempt.has_finished_at = database_utc(self.alias), True
        attempt.finish_hash_value, attempt.has_finish_hash = data["manifestSha256"], True
        receipt = {
            "attemptId": attempt.business_id,
            "accepted": True,
            "outcome": facts["outcome"],
            "manifestSha256": attempt.finish_hash_value,
        }
        attempt.finish_receipt, attempt.updated_by = receipt, self.actor
        job.state, job.outcome_value, job.has_outcome = "FINISHED", facts["outcome"], True
        release_attempt_capacity(self.alias, attempt, self.actor)
        retry_candidate = (
            job.kind == "TEST"
            and job.max_retries == 1
            and attempt.attempt_no == 1
            and attempt.outcome in {"FAILED", "ERROR"}
            and not was_cancelled
        )
        if retry_candidate and not safe_to_retry:
            attempt.facts = {**facts, "retryReasonCode": "RETRY_SAFETY_UNCONFIRMED"}
        attempt.save(
            using=self.alias,
            update_fields=[
                "phase",
                "outcome_value",
                "has_outcome",
                "facts",
                "finished_at_value",
                "has_finished_at",
                "finish_hash_value",
                "has_finish_hash",
                "finish_receipt",
                "updated_by",
                "capacity_state",
            ],
        )
        if retry_candidate and safe_to_retry:
            self._retry(job, attempt)
        else:
            aggregate_job(self.alias, self.actor, self.authority.workspace, job, attempt)
        return receipt

    def _retry(self, job: JobRow, attempt: AttemptRow) -> None:
        sources = self.sources
        snapshot = json.loads(self._artifact(attempt.snapshot_hash).content)
        snapshot["attemptNo"], snapshot["namespace"] = 2, "attempt_" + uuid4().hex
        job.snapshot_hash = sources.store(canonical_bytes(snapshot))
        assignment = json.loads(self._artifact(attempt.manifest_hash).content)
        assignment["snapshotSha256"] = assignment["executionSnapshotSha256"] = job.snapshot_hash
        job.manifest_hash = sources.store(canonical_bytes(assignment))
        if cleanup_hash := job.required_capabilities.get("cleanupSnapshotSha256"):
            cleanup = json.loads(self._artifact(cleanup_hash).content)
            cleanup["namespace"] = snapshot["namespace"]
            job.required_capabilities = {
                **job.required_capabilities,
                "cleanupSnapshotSha256": sources.store(canonical_bytes(cleanup)),
            }
        job.state, job.outcome_value, job.has_outcome, job.updated_by = (
            "QUEUED",
            "",
            False,
            self.actor,
        )
        job.save(
            using=self.alias,
            update_fields=[
                "snapshot_hash",
                "manifest_hash",
                "required_capabilities",
                "state",
                "outcome_value",
                "has_outcome",
                "updated_by",
            ],
        )
        if job.has_case_execution_id:
            CaseExecutionRow.objects.using(self.alias).filter(
                workspace_id=job.workspace_id, business_id=job.case_execution_id
            ).update(state="QUEUED", outcome_value="", has_outcome=False, updated_by=self.actor)

    def _validation(
        self,
        job: JobRow,
        attempt: AttemptRow,
        trust: str,
        manifest: dict[str, Any],
        uploaded: dict[str, AttemptUploadRow],
        evidence_complete: bool,
        matched_evidence: list[AttemptUploadRow],
    ) -> dict[str, Any]:
        """历史设备校验完成仍须对照当前批准引擎、冻结计划和已上传字节，匹配后才能写入可发布的校验回执。"""
        if trust != "MANAGED":
            raise Problem(
                403, "UNTRUSTED_COMPILER", "Only approved managed compiler completion may publish"
            )
        source = json.loads((self._artifact(attempt.snapshot_hash)).content)
        # 已领取的任务可能跨越批准库存更新，签发前用当前发行条目和任务冻结能力重新判断是否可以接纳完成。
        engine = ApprovedEngines(self.settings).require_validation(
            source["engineVersion"],
            job.required_capabilities,
            inventory_hash=manifest["engineInventorySha256"],
        )
        if not evidence_complete:
            raise Problem(
                409, "INVALID_EVIDENCE", "Compiler evidence must match retained uploads and events"
            )
        if manifest["businessOutcome"] == "ERROR":
            required_logs = set(manifest["requiredEvidence"]) & {
                e["sha256"] for e in manifest["evidence"]
            }
            if not any(
                u.sha256 in required_logs and u.metadata_json["kind"] == "LOG" and u.size_bytes > 0
                for u in matched_evidence
            ):
                raise Problem(
                    409,
                    "COMPILE_DIAGNOSTIC_REQUIRED",
                    "Compilation failure requires an uploaded nonempty LOG",
                )
            return {
                "outcome": "ERROR",
                "business": "ERROR",
                "cleanup": manifest["cleanupStatus"],
                "evidence": "COMPLETE",
                "errorCode": manifest["failureCode"],
                **({"diagnostics": manifest["diagnostics"]} if "diagnostics" in manifest else {}),
            }
        bundle_hash = manifest["compiledBundleSha256"]
        if bundle_hash not in uploaded:
            raise Problem(
                409,
                "COMPILED_BYTES_REQUIRED",
                "Compiled descriptor must be uploaded by this Attempt",
            )
        bundle = json.loads((self._artifact(bundle_hash)).content)
        if (
            validate_schema("CompiledAssetBundle", bundle)
            or bundle["sourceHash"] != source["sourceHash"]
            or any(
                bundle[k] != engine[k]
                for k in ["engineVersion", "compilerVersion", "runnerSdkVersion", "dependencies"]
            )
        ):
            raise Problem(
                409,
                "INVALID_COMPILED_BUNDLE",
                "Compiled descriptor differs from frozen source or approved engine",
            )
        files = {f["path"]: f for f in bundle["files"]}
        if len(files) != len(bundle["files"]) or sorted(
            e["caseVersionId"] for e in bundle["entrypoints"]
        ) != sorted(source["entryCaseVersionIds"]):
            raise Problem(409, "INVALID_COMPILED_BUNDLE", "Compiled entries differ")
        for file in [*bundle["files"], *engine["files"]]:
            if (
                file["sha256"] not in uploaded
                or (self._artifact(file["sha256"])).size_bytes != file["sizeBytes"]
            ):
                raise Problem(
                    409, "COMPILED_BYTES_REQUIRED", "Actual approved file bytes are missing"
                )
        for fixed in engine["files"]:
            if fixed["path"] != "engine/compiler.tgz" and files.get(fixed["path"]) != fixed:
                raise Problem(409, "ENGINE_INVENTORY_MISMATCH", "Release files differ")
        source_file = files.get("source/asset-snapshot.json")
        expected_source = (
            {k: v for k, v in source.items() if k != "validationTarget"}
            if source["entryCaseVersionIds"]
            else source
        )
        if job.required_capabilities.get("connectedDatasets"):
            expected_source = project_source(expected_source)
        if (
            not source_file
            or (self._artifact(source_file["sha256"])).content != canonical_bytes(expected_source)
            or bool(bundle.get("validationOnly")) != (not source["entryCaseVersionIds"])
            or any(
                e["path"] != f"cases/{e['caseVersionId']}.test.ts" or e["path"] not in files
                for e in bundle["entrypoints"]
            )
        ):
            raise Problem(
                409,
                "INVALID_COMPILED_SOURCE",
                "Retained compiler source or entrypoints differ from frozen assignment",
            )
        metadata = files.get("metadata/expected-plans.json")
        if not metadata:
            raise Problem(409, "EXPECTED_PLAN_REQUIRED", "Compiler must emit expected plan")
        plans = json.loads((self._artifact(metadata["sha256"])).content)
        if validate_schema("ExpectedPlansV1", plans) or sorted(
            p["caseVersionId"] for p in plans["cases"]
        ) != sorted(source["entryCaseVersionIds"]):
            raise Problem(409, "EXPECTED_PLAN_REQUIRED", "Expected plan does not match source")
        if manifest["businessOutcome"] != "PASSED" or manifest["cleanupStatus"] not in {
            "NOT_REQUIRED",
            "SUCCEEDED",
        }:
            return {
                "outcome": "ERROR",
                "business": manifest["businessOutcome"],
                "cleanup": manifest["cleanupStatus"],
                "evidence": "COMPLETE",
            }
        target = source["validationTarget"]
        ValidationReceiptRow.objects.using(self.alias).create(
            business_id=str(uuid4()),
            workspace_id=job.workspace_id,
            resource_id=target["resourceId"],
            job_id=job.business_id,
            revision=target["revision"],
            source_hash=source["sourceHash"],
            engine_version=source["engineVersion"],
            compiled_bundle_sha256=bundle_hash,
            runtime_id_value=attempt.runtime_id,
            has_runtime_id=True,
            attempt_id_value=attempt.business_id,
            has_attempt_id=True,
            has_server_compilation_id=False,
            compiler_trust="MANAGED",
            validated_at=database_utc(self.alias),
            created_by=self.actor,
            updated_by=self.actor,
        )
        return {
            "outcome": "PASSED",
            "business": "PASSED",
            "cleanup": manifest["cleanupStatus"],
            "evidence": "COMPLETE",
        }
