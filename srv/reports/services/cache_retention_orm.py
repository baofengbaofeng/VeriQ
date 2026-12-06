"""Check current workspace artifact references through registered Django models.

Only inline bytes whose lack of holders is confirmed within a bounded budget are reclaimed.
"""

from collections.abc import Iterator
from datetime import timedelta
from hashlib import sha256
import json
import math
import re
from typing import Any, NamedTuple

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
    """Use a stable reason instead of business payload and paths when the reference closure is unprovable.

    The caller writes only the reason to a minimal audit row and keeps all candidates, never treating
    an unknown format as an ordinary leaf with no child references.
    """


def references(value: Any, *, depth: int = 0) -> set[str]:
    """Conservatively collect every hex content digest in JSON keys, values, and text.

    Hashes that are not actual artifact references merely protect extra content; exceeding nesting
    bounds or non-portable values make the closure unprovable and must not be silently ignored.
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


class _ReferenceTable(NamedTuple):
    """Describe the workspace-scoped digest and JSON roots in a registered database table."""

    model: type[models.Model]
    hashes: dict[str, str]
    documents: list[str]

    def rows(self, alias: str, workspace: str) -> models.QuerySet[Any]:
        """Use Django's unfiltered base manager so every retained database row participates."""
        # The default application manager may filter records that still pin artifact bytes.
        # pylint: disable-next=protected-access
        return self.model._base_manager.using(alias).filter(workspace_id=workspace)

    def projection(self) -> dict[str, Any]:
        """Exclude absent optional hashes using the database's corresponding presence flag."""
        # The registry maps physical column names to the exact ORM field attributes.
        metadata = self.model._meta  # pylint: disable=protected-access
        fields = {field.column: field.attname for field in metadata.local_concrete_fields}
        selected = {
            field: fields["has_" + column]
            for column, field in self.hashes.items()
            if "has_" + column in fields
        }
        return {
            f"root_{index}": (
                Case(When(**{selected[field]: True}, then=F(field)))
                if field in selected
                else F(field)
            )
            for index, field in enumerate(self.hashes.values())
        }

    def collect(
        self, rows: list[dict[str, Any]], roots: set[str], strong: set[str], byte_budget: int
    ) -> int:
        """Consume bounded JSON bytes and collect validated digest columns from the selected rows."""
        for row in rows:
            for index, column in enumerate(self.hashes):
                digest = row[f"root_{index}"]
                if digest is None:
                    continue
                if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
                    raise IncompleteGraph("root_hash")
                roots.add(digest)
                if column in REFERENCE_COLUMNS:
                    strong.add(digest)
            for field in self.documents:
                value = row[field]
                try:
                    byte_budget -= len(json.dumps(value, allow_nan=False).encode())
                except (TypeError, ValueError):
                    raise IncompleteGraph("root_json") from None
                if byte_budget < 0:
                    raise IncompleteGraph("byte_budget")
                roots.update(references(value))
        return byte_budget


def _check_query_budget(
    query: models.QuerySet[Any], documents: list[str], row_budget: int, byte_budget: int
) -> None:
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


def _reference_tables() -> Iterator[_ReferenceTable]:
    """Identify workspace digests and JSON reference roots from current ORM-registered tables and columns.

    The query scope avoids downloading raw bytes.
    """
    for table in apps.get_models():
        # Django exposes registered physical columns through the model metadata API.
        metadata = table._meta  # pylint: disable=protected-access
        if metadata.managed or table is ArtifactRow:
            continue
        fields = {field.column: field for field in metadata.local_concrete_fields}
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
            yield _ReferenceTable(table, hashes, documents)


def archive_pinned(alias: str, bundle: BundleRow) -> bool:
    """Check whether other finalized records and active frozen closures in the workspace reference the archived digest.

    Any match keeps the original bytes.
    """
    for table in _reference_tables():
        # Match physical upload tables even if multiple model classes share the mapping.
        metadata = table.model._meta  # pylint: disable=protected-access
        preserve_uploads = metadata.db_table in {
            "veriq_attempt_uploads",
            "veriq_offline_import_uploads",
        }
        restricted = {
            field: bundle.archive_hash
            for column, field in table.hashes.items()
            if column in REFERENCE_COLUMNS or preserve_uploads
        }
        conditions = Q()
        for field, expected in restricted.items():
            conditions |= Q(**{field: expected})
        if not restricted:
            continue
        holders = table.rows(alias, bundle.workspace_id).filter(conditions)
        if table.model is BundleRow:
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
    """First aggregate the real matching row count and column byte size in the database.

    Reference fields load only when the budget allows, preventing scans from inflating process
    memory.
    """
    roots: set[str] = set()
    strong: set[str] = set()
    row_budget = settings.lifecycle_graph_max_rows
    byte_budget = settings.lifecycle_graph_max_bytes
    for table in _reference_tables():
        query = table.rows(alias, workspace)
        _check_query_budget(query, table.documents, row_budget, byte_budget)
        rows = list(query.values(*table.documents, **table.projection())[: row_budget + 1])
        if len(rows) > row_budget:
            raise IncompleteGraph("root_budget")
        row_budget -= len(rows)
        byte_budget = table.collect(rows, roots, strong, byte_budget)
    return roots, strong, byte_budget


def _document_references(raw: bytes, media: str) -> set[str]:
    try:
        if media == "application/json" or media.endswith("+json"):
            return references(json.loads(raw))
        if media.startswith("text/") or media in {
            "application/javascript",
            "application/typescript",
        }:
            return references(raw.decode("utf-8"))
        raise IncompleteGraph("unknown_media")
    except (UnicodeDecodeError, ValueError):
        raise IncompleteGraph("malformed_document") from None


def _verified_children(
    rows: models.QuerySet[ArtifactRow], digest: str, strong: bool, byte_budget: int
) -> tuple[int, set[str]]:
    identity = (
        rows.annotate(
            stored_size=Func("content", function="LENGTH", output_field=models.BigIntegerField())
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
        if strong:
            raise IncompleteGraph("missing_root")
        return 0, set()
    size, backend, expired, media, has_content, stored_size = identity
    if expired:
        return 0, set()
    media = media.split(";", 1)[0].lower()
    if media in BINARY_LEAVES:
        return 0, set()
    if backend != "INLINE":
        raise IncompleteGraph("external_document")
    if not has_content or size > byte_budget or size < 0 or stored_size != size:
        raise IncompleteGraph("byte_budget")
    raw = rows.values_list("content", flat=True).get()
    if raw is None or len(raw) != size or sha256(raw).hexdigest() != digest:
        raise IncompleteGraph("corrupt_document")
    return size, _document_references(raw, media)


def protected_closure(alias: str, workspace: str, settings: Settings) -> set[str]:
    """Traverse every verified reference until the full closure is known.

    On an unknown type, missing strong reference, or exhausted budget, bytes that may be involved are
    retained.
    """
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
        consumed, children = _verified_children(
            artifacts.filter(sha256=digest), digest, digest in strong, byte_budget
        )
        byte_budget -= consumed
        pending.extend(children - protected)
    return protected


# The lifecycle dispatcher passes the actor, workspace, configuration and continuation together.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def expire_cache(
    alias: str, actor: str, settings: Settings, workspace: str, limit: int, cursor: str
) -> tuple[int, bool, str | None]:
    """Clear proven-unreachable expired inline bytes in the installation transaction.

    The original storage identity and tombstone are kept for audit and repeat maintenance.
    """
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
