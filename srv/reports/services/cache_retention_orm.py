"""从已注册的 Django 模型核查当前工作区制品引用，仅回收能在有限预算内确认无持有者的内联字节。"""

from collections.abc import Iterator
from datetime import timedelta
from hashlib import sha256
import json
import math
import re
from typing import Any

from django.apps import apps
from django.db import models
from django.db.models import Case, Count, F, Func, Q, Sum, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast

from srv.bundles.models import BundleRow
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.execution.models import JobRow
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.reports.models import ArtifactRow

DIGEST = re.compile(r"(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])")
REFERENCE_COLUMNS = {
    "source_hash",
    "snapshot_hash",
    "manifest_hash",
    "archive_hash",
    "source_snapshot_hash",
    "compiled_bundle_sha256",
}
BINARY_LEAVES = {
    "application/zip",
    "application/octet-stream",
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "video/webm",
}


class IncompleteGraph(ValueError):
    """引用闭包不能完整证明时使用稳定原因代替业务载荷和路径，调用方仅把原因写入最小审计行并保留全部候选，
    不把未知格式当成没有子引用的普通叶子节点。
    """


def references(value: Any, *, depth: int = 0) -> set[str]:
    """保守收集 JSON 键值及文本中出现的全部十六进制内容摘要，实际不是制品引用的哈希只会额外保护内容；
    超过嵌套边界或非可移植值导致闭包不可证明，不能安静忽略。
    """
    if depth > 64:
        raise IncompleteGraph("depth")
    if isinstance(value, str):
        return set(DIGEST.findall(value))
    if isinstance(value, float) and not math.isfinite(value):
        raise IncompleteGraph("nonfinite")
    if value is None or isinstance(value, (int, float, bool)):
        return set()
    if isinstance(value, dict):
        result = set()
        for key, child in value.items():
            result.update(references(key, depth=depth + 1))
            result.update(references(child, depth=depth + 1))
        return result
    if isinstance(value, list):
        result = set()
        for child in value:
            result.update(references(child, depth=depth + 1))
        return result
    raise IncompleteGraph("value")


def _reference_tables() -> Iterator[tuple[type[models.Model], dict[str, str], list[str]]]:
    """按现行 ORM 注册的物理表和列识别工作区摘要与 JSON 引用根，保留无需下载原字节的查询范围。"""
    for table in apps.get_models():
        if table._meta.managed or table is ArtifactRow:
            continue
        fields = {field.column: field for field in table._meta.local_concrete_fields}
        if "workspace_id" not in fields:
            continue
        hashes = {
            column: field.attname
            for column, field in fields.items()
            if column in REFERENCE_COLUMNS or column == "sha256"
        }
        documents = [
            field.attname for field in fields.values() if isinstance(field, models.JSONField)
        ]
        if hashes or documents:
            yield table, hashes, documents


def archive_pinned(alias: str, bundle: BundleRow) -> bool:
    """检查同工作区的其他已定稿记录和活跃冻结闭包是否仍引用该归档摘要，任一匹配都会保留原字节。"""
    for model, hashes, _ in _reference_tables():
        preserve_uploads = model._meta.db_table in {
            "veriq_attempt_uploads",
            "veriq_offline_import_uploads",
        }
        restricted = {
            field: bundle.archive_hash
            for column, field in hashes.items()
            if column in REFERENCE_COLUMNS or preserve_uploads
        }
        conditions = Q()
        for field, expected in restricted.items():
            conditions |= Q(**{field: expected})
        if not restricted:
            continue
        holders = model._base_manager.using(alias).filter(
            conditions, workspace_id=bundle.workspace_id
        )
        if model is BundleRow:
            holders = holders.exclude(
                Q(business_id=bundle.business_id)
                & ~Q(manifest_hash=bundle.archive_hash)
                & ~Q(snapshot_hash=bundle.archive_hash)
            )
        if holders.exists():
            return True
    return (
        JobRow.objects.using(alias)
        .alias(
            cleanup_hash=Cast(
                KeyTextTransform("cleanupSnapshotSha256", "required_capabilities"),
                models.CharField(),
            )
        )
        .filter(
            workspace_id=bundle.workspace_id,
            cleanup_hash=bundle.archive_hash,
        )
        .exists()
    )


def _roots(alias: str, workspace: str, settings: Settings) -> tuple[set[str], set[str], int]:
    """先在数据库汇总真实匹配行数与列的字节数，在预算允许后才加载引用字段，避免扫描撑大进程内存。"""
    roots: set[str] = set()
    strong: set[str] = set()
    row_budget = settings.lifecycle_graph_max_rows
    byte_budget = settings.lifecycle_graph_max_bytes
    for table, hashes, documents in _reference_tables():
        query = table._base_manager.using(alias).filter(workspace_id=workspace)
        sizes = {
            f"document_bytes_{index}": Func(
                F(field), function="OCTET_LENGTH", output_field=models.BigIntegerField()
            )
            for index, field in enumerate(documents)
        }
        limited = query.annotate(**sizes).values("pk", *sizes)[: row_budget + 1]
        totals = limited.aggregate(
            scanned=Count("pk"),
            **{f"total_{field}": Sum(field, default=0) for field in sizes},
        )
        if totals["scanned"] > row_budget:
            raise IncompleteGraph("root_budget")
        if sum(totals[f"total_{field}"] for field in sizes) > byte_budget:
            raise IncompleteGraph("byte_budget")
        field_names = {field.column: field.attname for field in table._meta.local_concrete_fields}
        selected = {
            field: field_names["has_" + column]
            for column, field in hashes.items()
            if "has_" + column in field_names
        }
        projection = {
            f"root_{index}": (
                Case(When(**{selected[field]: True}, then=F(field)))
                if field in selected
                else F(field)
            )
            for index, field in enumerate(hashes.values())
        }
        rows = list(query.values(*documents, **projection)[: row_budget + 1])
        if len(rows) > row_budget:
            raise IncompleteGraph("root_budget")
        row_budget -= len(rows)
        for row in rows:
            for column, projected in zip(hashes, projection, strict=True):
                digest = row[projected]
                if digest is None:
                    continue
                if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
                    raise IncompleteGraph("root_hash")
                roots.add(digest)
                if column in REFERENCE_COLUMNS:
                    strong.add(digest)
            for field in documents:
                value = row[field]
                try:
                    byte_budget -= len(json.dumps(value, allow_nan=False).encode())
                except (TypeError, ValueError):
                    raise IncompleteGraph("root_json") from None
                if byte_budget < 0:
                    raise IncompleteGraph("byte_budget")
                roots.update(references(value))
    return roots, strong, byte_budget


def protected_closure(alias: str, workspace: str, settings: Settings) -> set[str]:
    """遍历每个已核验引用直到查清完整闭包，遇到未知类型、缺失强引用或预算耗尽时保留可能涉及的字节。"""
    roots, strong, byte_budget = _roots(alias, workspace, settings)
    protected: set[str] = set()
    pending = list(roots)
    artifacts = ArtifactRow.objects.using(alias).filter(workspace_id=workspace)
    while pending:
        digest = pending.pop()
        if digest in protected:
            continue
        protected.add(digest)
        if len(protected) > settings.lifecycle_graph_max_nodes:
            raise IncompleteGraph("node_budget")
        rows = artifacts.filter(sha256=digest)
        identity = (
            rows.annotate(
                stored_size=Func(
                    "content", function="LENGTH", output_field=models.BigIntegerField()
                )
            )
            .values_list(
                "size_bytes",
                "storage_backend",
                "has_expired_at",
                "media_type",
                "has_content",
                "stored_size",
            )
            .first()
        )
        if identity is None:
            if digest in strong:
                raise IncompleteGraph("missing_root")
            continue
        size, backend, expired, media, has_content, stored_size = identity
        if expired:
            continue
        media = media.split(";", 1)[0].lower()
        if media in BINARY_LEAVES:
            continue
        if backend != "INLINE":
            raise IncompleteGraph("external_document")
        if not has_content or size > byte_budget or size < 0 or stored_size != size:
            raise IncompleteGraph("byte_budget")
        raw = rows.values_list("content", flat=True).get()
        if raw is None or len(raw) != size or sha256(raw).hexdigest() != digest:
            raise IncompleteGraph("corrupt_document")
        byte_budget -= size
        try:
            if media == "application/json" or media.endswith("+json"):
                children = references(json.loads(raw))
            elif media.startswith("text/") or media in {
                "application/javascript",
                "application/typescript",
            }:
                children = references(raw.decode("utf-8"))
            else:
                raise IncompleteGraph("unknown_media")
        except (UnicodeDecodeError, ValueError):
            raise IncompleteGraph("malformed_document") from None
        pending.extend(children - protected)
    return protected


def expire_cache(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """在安装事务内清除已证明不可达的到期内联字节，保留原存储身份和墓碑以支持审计及重复维护。"""
    if cursor and not DIGEST.fullmatch(cursor):
        raise Problem(400, "INVALID_CURSOR", "Cache retention cursor is invalid")
    current = database_utc(alias)
    try:
        protected = protected_closure(alias, workspace, settings)
    except IncompleteGraph as error:
        record_domain_audit(
            alias,
            actor,
            "artifact.gc_preserved_" + str(error),
            workspace,
            workspace_id=workspace,
            occurred_at=current,
        )
        return 0, False, None
    artifacts = ArtifactRow.objects.using(alias).filter(workspace_id=workspace)
    digests = list(
        artifacts.filter(
            sha256__gt=cursor,
            storage_backend="INLINE",
            has_expired_at=False,
            created_at__lt=current - timedelta(days=settings.metadata_retention_days),
        )
        .order_by("sha256")
        .values_list("sha256", flat=True)[: limit + 1]
    )
    retired = set(digests[:limit]) - protected
    count = artifacts.filter(sha256__in=retired).update(
        content=b"",
        has_content=False,
        expired_at=current,
        has_expired_at=True,
        deleted_at=current,
        has_deleted_at=True,
        updated_by=actor,
    )
    more = len(digests) > limit
    return count, more, digests[limit - 1] if more else None
