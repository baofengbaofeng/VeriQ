"""Durably stage business attachments in their owning transaction before publishing to S3."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
from logging import WARNING
from typing import TYPE_CHECKING, Any, Literal
from uuid import UUID

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from django.db import DatabaseError, models, transaction
from django.db.models.functions import Now

from srv.config.settings import Settings
from srv.core.log import log
from srv.core.models import AttributedRow
from srv.core.outbound import s3_operation
from srv.core.problem import Problem

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

AttachmentDomain = Literal["agent", "requirement", "defect"]


class OriginalAttachmentRow(AttributedRow):
    """Shared storage fields; each concrete table has its own physical parent and permissions."""

    business_id: models.CharField[str, str] = models.CharField(max_length=45, unique=True)
    name: models.CharField[str, str] = models.CharField(max_length=200)
    size_bytes: models.PositiveIntegerField[int, int] = models.PositiveIntegerField()
    sha256: models.CharField[str, str] = models.CharField(max_length=100)
    storage_backend: models.CharField[str, str] = models.CharField(max_length=10)
    bucket: models.CharField[str, str] = models.CharField(max_length=255)
    object_key: models.CharField[str, str] = models.CharField(max_length=512)
    payload: models.BinaryField[bytes, bytes | memoryview] = models.BinaryField()
    deleted: models.BooleanField[bool, bool] = models.BooleanField(default=False)
    created_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())
    updated_at: models.DateTimeField[datetime, datetime] = models.DateTimeField(db_default=Now())

    # pylint: disable-next=too-few-public-methods
    class Meta(AttributedRow.Meta):
        """Map this attachment to its owning table."""

        abstract = True


def attachment_fields(
    settings: Settings,
    workspace_id: str,
    domain: AttachmentDomain,
    business_id: str,
    raw_bytes: bytes,
) -> dict[str, Any]:
    """Commit raw bytes with the parent; a crash can never leave a successful upload unreadable."""
    bucket = settings.artifact_s3_bucket if settings.attachment_backend == "S3" else ""
    if bucket is None:
        raise Problem(503, "ARTIFACT_STORE_UNAVAILABLE", "S3 bucket is not configured")
    object_key = ""
    if bucket:
        object_key = f"attachments/{UUID(workspace_id)}/{domain}/{UUID(business_id)}"
    return {
        "size_bytes": len(raw_bytes),
        "sha256": sha256(raw_bytes).hexdigest(),
        "payload": raw_bytes,
        "storage_backend": "PENDING" if bucket else "DB",
        "bucket": bucket,
        "object_key": object_key,
    }


@contextmanager
def _client(settings: Settings) -> Iterator["S3Client"]:
    client = boto3.client(
        "s3",
        endpoint_url=settings.artifact_s3_endpoint,
        region_name=settings.artifact_s3_region,
        config=Config(
            connect_timeout=5,
            read_timeout=15,
            retries={"total_max_attempts": 1},
            s3={"addressing_style": "path"},
        ),
    )
    try:
        yield client
    finally:
        client.close()


def _verified(row: OriginalAttachmentRow, payload: bytes) -> bytes:
    if len(payload) != row.size_bytes or sha256(payload).hexdigest() != row.sha256:
        raise Problem(
            503, "ATTACHMENT_INTEGRITY_FAILED", "The attachment failed integrity verification"
        )
    return payload


def _read_object(client: "S3Client", row: OriginalAttachmentRow) -> bytes:
    with s3_operation("storage.get"):
        response = client.get_object(Bucket=row.bucket, Key=row.object_key)
        stream = response["Body"]
        try:
            return _verified(row, stream.read(row.size_bytes + 1))
        finally:
            stream.close()


def read_original(settings: Settings, row: OriginalAttachmentRow) -> bytes:
    """Return verified original bytes from the locator captured by the authorized caller."""
    if row.storage_backend in {"DB", "PENDING"}:
        return _verified(row, bytes(row.payload))
    if row.storage_backend != "S3":
        raise Problem(503, "ARTIFACT_STORE_UNAVAILABLE", "Unknown attachment storage backend")
    try:
        with _client(settings) as client:
            return _read_object(client, row)
    except (ClientError, BotoCoreError, OSError) as exc:
        raise Problem(
            503, "ARTIFACT_STORE_UNAVAILABLE", "Cannot read the stored attachment"
        ) from exc


def publish_pending(
    alias: str, settings: Settings, model: type[OriginalAttachmentRow], pk: int
) -> None:
    """Multiple nodes may publish the same immutable key. Clear the DB copy only after readback."""
    pending = model.objects.using(alias).filter(pk=pk, storage_backend="PENDING", deleted=False)
    row = pending.first()
    if row is None:
        return
    payload = _verified(row, bytes(row.payload))
    with _client(settings) as client:
        try:
            with s3_operation("storage.put"):
                client.put_object(
                    Bucket=row.bucket, Key=row.object_key, Body=payload, IfNoneMatch="*"
                )
        except ClientError as exc:
            if exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") != 412:
                raise
        _read_object(client, row)
    pending.filter(sha256=row.sha256, object_key=row.object_key, bucket=row.bucket).update(
        payload=b"", storage_backend="S3"
    )


def try_publication(
    alias: str, settings: Settings, model: type[OriginalAttachmentRow], pk: int
) -> None:
    """Attempt publication once and leave transient failures for the worker."""
    try:
        publish_pending(alias, settings, model, pk)
    except (ClientError, BotoCoreError, DatabaseError, Problem, OSError):
        # A committed row remains independently readable. Never log object contents or credentials.
        log(
            "_undef",
            "attachments.publication_deferred",
            level=WARNING,
            # Django exposes the mapped SQL table name through its public _meta API.
            table=model._meta.db_table,  # pylint: disable=protected-access
            row_id=pk,
        )


def schedule_publication(alias: str, settings: Settings, row: OriginalAttachmentRow) -> None:
    """Publish a pending attachment only after its owning transaction commits."""
    if row.storage_backend == "PENDING":
        model, pk = type(row), row.pk
        transaction.on_commit(lambda: try_publication(alias, settings, model, pk), using=alias)
