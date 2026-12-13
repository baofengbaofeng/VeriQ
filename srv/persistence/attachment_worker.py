"""Retry durable S3 publications after an outage or a process exit."""

import asyncio
from logging import WARNING

from django.apps import apps
from django.db import DatabaseError

from srv.config.settings import Settings
from srv.core.log import log
from srv.persistence.attachment_storage import OriginalAttachmentRow, try_publication
from srv.persistence.django_orm import orm_alias, run_orm_connection


async def serve_attachment_worker(settings: Settings) -> None:
    """Retry pending uploads in batches across all registered attachment models."""
    alias = orm_alias(settings)
    models = [m for m in apps.get_models() if issubclass(m, OriginalAttachmentRow)]
    cursors = {model: 0 for model in models}

    def retry_batch() -> None:
        for model in models:
            # Advance past failed uploads so an unavailable object cannot starve later records.
            ids = list(
                model.objects.using(alias)
                .filter(storage_backend="PENDING", deleted=False, pk__gt=cursors[model])
                .order_by("pk")
                .values_list("pk", flat=True)[:8]
            )
            for pk in ids:
                try_publication(alias, settings, model, pk)
            cursors[model] = ids[-1] if len(ids) == 8 else 0

    while True:
        try:
            await run_orm_connection(alias, retry_batch)
        except DatabaseError:
            log("_undef", "attachments.retry_deferred", level=WARNING)
        await asyncio.sleep(30)
