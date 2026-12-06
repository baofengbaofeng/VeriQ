"""Copy the working copy from the current MySQL static dataset draft.

Source kind, row count, and byte capacity are checked under the resource and revision lock.
"""

from django.db import connections
from django.db.models import CharField, F, Func, IntegerField, Value

from srv.core.problem import Problem
from srv.resources.models import ResourceDraftRow, ResourceRow

_DRAFT_ROWS_PATH = "$.document.source.rows"


def lock_static_dataset_draft(
    alias: str, workspace_id: str, resource_id: str, revision: int, capacity: int
) -> int:
    """Lock the resource and draft rows in the same workspace.

    Confirm the given revision contains a static JSON row array and return the byte count for
    capacity comparison.
    """
    drafts = ResourceDraftRow.objects.using(alias)
    kind = (
        ResourceRow.objects.using(alias)
        .select_for_update()
        .filter(workspace_id=workspace_id, business_id=resource_id)
        .values_list("kind", flat=True)
        .first()
    )
    rows = Func(F("document_json"), Value(_DRAFT_ROWS_PATH), function="JSON_EXTRACT")
    source_kind = Func(F("document_json"), Value("$.document.source.kind"), function="JSON_EXTRACT")
    draft = (
        drafts.select_for_update()
        .filter(workspace_id=workspace_id, resource_id=resource_id)
        .annotate(
            source_kind=Func(source_kind, function="JSON_UNQUOTE", output_field=CharField()),
            row_type=Func(rows, function="JSON_TYPE", output_field=CharField()),
            size=Func(rows, function="OCTET_LENGTH", output_field=IntegerField()),
            row_count=Func(rows, function="JSON_LENGTH", output_field=IntegerField()),
        )
        .values_list("revision", "source_kind", "row_type", "size", "row_count")
        .first()
    )
    if kind is None or draft is None:
        raise Problem(404, "DRAFT_NOT_FOUND", "Draft not found")
    if revision != draft[0]:
        raise Problem(409, "STALE_REVISION", "Draft revision changed")
    if (kind, *draft[1:3]) != ("DATASET", "STATIC", "ARRAY"):
        raise Problem(400, "INVALID_TABLE_SOURCE", "A saved static dataset draft is required")
    size, count = draft[3:]
    if count > 500000:
        raise Problem(400, "INVALID_REQUEST", "Invalid temporary table kind or rows")
    if size > capacity:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    return int(size)


# The temporary-query domain calls this operation with the exact source revision and destination query.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def copy_static_dataset_draft(
    alias: str, actor: str, workspace_id: str, resource_id: str, revision: int, query_id: str
) -> None:
    """Write the locked exact draft revision into the current temporary query.

    Row snapshot selection and writing both complete on the same database connection.
    """
    # The ORM does not support INSERT SELECT. Reuse the locked revision and copy the JSON directly on
    # the same connection.
    with connections[alias].cursor() as cursor:
        cursor.execute(
            """INSERT INTO veriq_table_query_rows
               (query_id, row_id, position, value, search_text, created_by, updated_by)
               SELECT %s, 'rows', 0, JSON_EXTRACT(document_json, %s), '', %s, %s
               FROM veriq_resource_drafts
               WHERE workspace_id=%s AND resource_id=%s AND revision=%s""",
            [
                query_id,
                _DRAFT_ROWS_PATH,
                actor,
                actor,
                workspace_id,
                resource_id,
                revision,
            ],
        )
