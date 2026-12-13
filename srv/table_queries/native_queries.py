"""Hand authenticated requests to the same temporary query context's registration, revision lock, and pagination."""

import json
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from django.db import connections
from django.db.backends.utils import CursorWrapper
from django.db.models.expressions import RawSQL
from django.db.models import (
    BinaryField,
    FloatField,
    CharField,
    Count,
    F,
    Func,
    IntegerField,
    QuerySet,
    Sum,
    Value,
)
from django.db.models.functions import Cast, Lower
from django.db.models.lookups import Contains
from rest_framework.request import Request

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.resources.datasets.services.table_source_orm import (
    copy_static_dataset_draft,
    lock_static_dataset_draft,
)
from srv.resources.services.editor_choices import scope_filters
from srv.table_queries.models import TableQueryContextRow, TableQueryValueRow
from srv.table_queries.services.table_query import (
    DRAFT_DATASET,
    PACKED_DATASET,
    TABLE_QUERY_BYTES,
    TABLE_QUERY_TTL,
    cleanup_table_queries,
    delete_table_query_values,
    pack_dataset_rows,
    prepare_http_sample,
    prepare_temporary_rows,
)
from srv.transport.native_control import (
    native_employee,
    native_state,
)
from srv.transport.pagination import Page
from srv.workspaces.native_access import authorize_workspace

SNAPSHOT_KINDS = {DRAFT_DATASET, PACKED_DATASET}


@dataclass(frozen=True)
class TableQueryFilters:
    """Save the parsed selector and row-category conditions of the request.

    Reads combine them with the in-lock query kind, forbidding mixing filter semantics across temporary table types.
    """

    choice_field: str | None = None
    step_index: int | None = None
    exact_choice: str | None = None
    row_type: str | None = None


def _metadata(context: TableQueryContextRow) -> dict[str, Any]:
    return {
        "id": context.business_id,
        "revision": context.revision,
        "expiresAt": stamp(context.expires_at),
    }


def _quota(alias: str, user_id: str, size: int, *, replacing: str | None = None) -> None:
    # All query producers, including HTTP-sample snapshots, take the same employee lock.
    EmployeeRow.objects.using(alias).select_for_update().values_list("id", flat=True).get(
        business_id=user_id
    )
    active = TableQueryContextRow.objects.using(alias).filter(user_id=user_id, expires_at__gt=now())
    if replacing is not None:
        active = active.exclude(business_id=replacing)
    totals = active.aggregate(count=Count("id"), size=Sum("byte_count", default=0))
    if totals["count"] >= 32 or totals["size"] + size > 128 * 1024 * 1024:
        raise Problem(429, "TABLE_QUERY_LIMIT", "Temporary table capacity has been reached")


def _store(request: Request, identifier: str, prepared: list[dict[str, Any]]) -> None:
    state = native_state(request)
    values = TableQueryValueRow.objects.using(state.alias)
    for start in range(0, len(prepared), 500):
        state.check_connected()
        values.bulk_create(
            [
                TableQueryValueRow(
                    query_id=identifier, created_by=state.actor, updated_by=state.actor, **row
                )
                for row in prepared[start : start + 500]
            ]
        )


def _register(request: Request, workspace_id: str, kind: str, size: int) -> TableQueryContextRow:
    state = native_state(request)
    state.check_connected()
    user_id = native_employee(request).business_id
    cleanup_table_queries(state.alias, owner=user_id)
    _quota(state.alias, user_id, size)
    return TableQueryContextRow.objects.using(state.alias).create(
        business_id=str(uuid4()),
        user_id=user_id,
        workspace_id=workspace_id,
        kind=kind,
        revision=1,
        byte_count=size,
        expires_at=now() + TABLE_QUERY_TTL,
        created_by=state.actor,
        updated_by=state.actor,
    )


def _from_draft(
    request: Request, workspace_id: str, source: dict[str, Any]
) -> TableQueryContextRow:
    state = native_state(request)
    resource_id = source["resourceId"]
    revision = source["revision"]
    size = lock_static_dataset_draft(
        state.alias, workspace_id, resource_id, revision, TABLE_QUERY_BYTES
    )
    context = _register(request, workspace_id, DRAFT_DATASET, size)
    copy_static_dataset_draft(
        state.alias, state.actor, workspace_id, resource_id, revision, context.business_id
    )
    return context


def _snapshot_expansion(saved: bool, searched: bool) -> str:
    """Build the source projection for original draft rows or packed working-copy rows."""
    columns = (
        "position FOR ORDINALITY, value JSON PATH '$', search_text MEDIUMTEXT PATH '$.key'"
        if saved
        else (
            "position FOR ORDINALITY, row_id VARCHAR(160) CHARACTER SET utf8mb4 "
            "COLLATE utf8mb4_bin PATH '$[0]', value JSON PATH '$[1]', "
            "search_text MEDIUMTEXT PATH '$[2]'"
        )
    )
    narrowed = "snapshot.value" if searched else "JSON_EXTRACT(snapshot.value, %s)"
    return (
        "FROM veriq_table_query_rows AS snapshot "
        f"JOIN JSON_TABLE({narrowed}, '$[*]' COLUMNS({columns})) AS items ON TRUE"
    )


def _numeric_path(column: str, saved: bool) -> str:
    """Bind a single validated JSON member as data, including literal dots in a field key."""
    root = "$" if saved else "$.row"
    return root + (".order" if column == "sibling_order" else ".values." + json.dumps(column[6:]))


def _numeric_expression(source: str) -> str:
    # Never order string contents, including numeric-looking text from an untrusted working copy.
    value = f"JSON_EXTRACT({source}, %s)"
    return (
        f"CASE WHEN JSON_TYPE({value}) IN ('INTEGER','DOUBLE','BOOLEAN') "
        f"THEN CAST({value} AS DOUBLE) END"
    )


def _snapshot_order(page: Page, saved: bool) -> tuple[str, list[str]]:
    terms = []
    params = []
    for item in page.ordering("position"):
        key = item.lstrip("-")
        expression = "items.position"
        if key != "position":
            expression = _numeric_expression("items.value")
            params.extend([_numeric_path(key, saved)] * 2)
        terms.append(expression + (" DESC" if item.startswith("-") else " ASC"))
    return ", ".join(terms), params


def _snapshot_window(
    cursor: CursorWrapper, identifier: str, page: Page, expanded: str
) -> tuple[str, list[Any], str, int]:
    """Count the matching rows and bind the SQL page without expanding unsearched rows."""
    offset = (page.page - 1) * page.size
    where = "WHERE snapshot.query_id=%s AND snapshot.row_id='rows'"
    if page.q or page.sort:
        matches = [identifier]
        if page.q:
            where += " AND LOWER(CAST(items.search_text AS CHAR)) LIKE %s ESCAPE '/'"
            escaped = page.q.lower().replace("/", "//").replace("%", "/%").replace("_", "/_")
            matches.append(f"%{escaped}%")
        cursor.execute(f"SELECT COUNT(*) {expanded} {where}", matches)
        params: list[Any] = [*matches, page.size, offset]
        limit = " LIMIT %s OFFSET %s"
    else:
        cursor.execute(
            "SELECT JSON_LENGTH(value) FROM veriq_table_query_rows "
            "WHERE query_id=%s AND row_id='rows'",
            [identifier],
        )
        params = [f"$[{offset} to {offset + page.size - 1}]", identifier]
        limit = ""
    count = cursor.fetchone()
    return where, params, limit, int(count[0]) if count else 0


_SAVED_ROW_PROJECTION = (
    "CAST(items.position + %s - 1 AS CHAR), "
    "JSON_OBJECT('row', items.value, 'index', items.position + %s - 1)"
)


def _snapshot_page(alias: str, context: TableQueryContextRow, page: Page) -> tuple[list[Any], int]:
    """Snapshot bodies never leave MySQL: search and count or narrow the JSON range first.

    Then expand the current page.
    """
    saved = context.kind == DRAFT_DATASET
    offset = (page.page - 1) * page.size
    expanded = _snapshot_expansion(saved, bool(page.q or page.sort))
    with connections[alias].cursor() as cursor:
        where, params, limit, total = _snapshot_window(cursor, context.business_id, page, expanded)
        if offset >= total:
            return [], total
        if saved:
            selected = _SAVED_ROW_PROJECTION
            position_offset = 0 if page.q or page.sort else offset
            params = [position_offset, position_offset, *params]
        else:
            selected = "items.row_id, items.value"
        ordering, paths = _snapshot_order(page, saved)
        if paths:
            params[-2:-2] = paths
        cursor.execute(
            f"SELECT {selected} {expanded} {where} ORDER BY {ordering}{limit}",
            params,
        )
        return [
            {"id": identifier, "value": json.loads(value)} for identifier, value in cursor
        ], total


def _choice_rows(
    values: QuerySet[TableQueryValueRow], field: str | None, index: int | None, exact: str | None
) -> QuerySet[TableQueryValueRow]:
    categories, comparison = scope_filters(field, index)
    scoped = values.alias(choice_category=_text_json("$[0]")).filter(choice_category__in=categories)
    if index is not None:
        step_count = values.filter(row_id="editor").values_list("value", flat=True).first()
        if (not isinstance(step_count, int) or isinstance(step_count, bool)) or index >= step_count:
            raise Problem(400, "INVALID_FILTER", "Step index is outside the editor revision")
        scoped = scoped.alias(choice_position=Cast(_text_json("$[1]"), IntegerField()))
        scoped = scoped.filter(**{f"choice_position__{comparison}": index})
    if exact is not None:
        scoped = scoped.alias(
            choice_label=Func(
                _text_json("$[2]"),
                template="CAST(%(expressions)s AS BINARY)",
                output_field=BinaryField(),
            )
        )
        scoped = scoped.filter(choice_label=exact.encode())
    return scoped


def _text_json(path: str) -> Func:
    value = Func(F("value"), Value(path), function="JSON_EXTRACT")
    return Func(value, function="JSON_UNQUOTE", output_field=CharField())


def _validate_page_filters(
    context: TableQueryContextRow, page: Page, filters: TableQueryFilters
) -> None:
    """Validate each selector and sort against the locked query kind before counting rows."""
    row_type = filters.row_type
    if row_type is not None and (context.kind != "FORM_ROWS" or not 1 <= len(row_type) <= 64):
        raise Problem(
            400, "INVALID_FILTER", "Row type requires a form-row context and 1–64 characters"
        )
    editor = context.kind == "EDITOR_CHOICES"
    if not editor and any(
        value is not None
        for value in (filters.choice_field, filters.step_index, filters.exact_choice)
    ):
        raise Problem(400, "INVALID_FILTER", "Choice filters require an editor context")
    for term in page.sort:
        key = term.lstrip("-")
        if key == "position" and not editor:
            continue
        if key in {"locator_type", "exact_match"} and context.kind == "FORM_ROWS":
            continue
        if (key == "sibling_order" or key.startswith("value.")) and (
            context.kind == "DATASET_ROWS" or context.kind in SNAPSHOT_KINDS
        ):
            continue
        raise Problem(400, "INVALID_SORT", "Field unavailable in this table")


def _ordered_values(
    values: QuerySet[TableQueryValueRow], page: Page
) -> QuerySet[TableQueryValueRow]:
    """Map the allowed sort keys to the corresponding text or numeric JSON expression."""
    ordering = []
    for index, item in enumerate(page.ordering("position")):
        key = item.lstrip("-")
        if key != "position":
            name = f"sort_key_{index}"
            if key in {"locator_type", "exact_match"}:
                values = values.alias(
                    **{name: _text_json("$.type" if key == "locator_type" else "$.exact")}
                )
            else:
                path = _numeric_path(key, False)
                values = values.alias(
                    **{
                        name: RawSQL(
                            _numeric_expression("`value`"), [path, path], output_field=FloatField()
                        )
                    }
                )
            key = name
        ordering.append(("-" if item.startswith("-") else "") + key)
    return values.order_by(*ordering)


def _page(
    alias: str,
    context: TableQueryContextRow,
    page: Page,
    filters: TableQueryFilters,
    *,
    sample_binding: str | None = None,
) -> tuple[list[Any], int]:
    if context.kind == "HTTP_SAMPLE" or sample_binding is not None:
        binding = (
            TableQueryValueRow.objects.using(alias)
            .filter(
                query_id=context.business_id,
                row_id="binding",
            )
            .values_list("value", flat=True)
            .first()
        )
        if context.kind != "HTTP_SAMPLE" or sample_binding is None or binding != sample_binding:
            raise Problem(404, "TABLE_QUERY_NOT_FOUND", "Temporary sample is unavailable")
    _validate_page_filters(context, page, filters)
    editor = context.kind == "EDITOR_CHOICES"
    row_type = filters.row_type
    if context.kind in SNAPSHOT_KINDS:
        return _snapshot_page(alias, context, page)
    values = TableQueryValueRow.objects.using(alias).filter(query_id=context.business_id)
    if context.kind == "HTTP_SAMPLE":
        values = values.exclude(row_id="binding")
    if editor:
        values = _choice_rows(
            values, filters.choice_field, filters.step_index, filters.exact_choice
        )
    if row_type is not None:
        type_value = Func(F("value"), Value("$.type"), function="JSON_EXTRACT")
        values = (
            values.alias(
                row_type=_text_json("$.type"),
                row_type_json=Func(type_value, function="JSON_TYPE", output_field=CharField()),
            )
            .filter(row_type=row_type)
            .exclude(row_type_json="NULL")
        )
    if page.q:
        values = values.filter(Contains(Lower(Cast("search_text", CharField())), page.q.lower()))
    total = values.count()
    offset = (page.page - 1) * page.size
    if offset >= total:
        return [], total
    rows = _ordered_values(values, page).values_list("row_id", "value")[offset : offset + page.size]
    return [
        {"id": identifier, "value": value[2] if editor else value} for identifier, value in rows
    ], total


def _locked_context(
    request: Request, workspace_id: str, query_id: str, *, renew: bool = True
) -> TableQueryContextRow:
    authorize_workspace(request, workspace_id, Permission.VIEW)
    context = (
        TableQueryContextRow.objects.using(native_state(request).alias)
        .select_for_update()
        .filter(
            business_id=query_id,
            user_id=native_employee(request).business_id,
            workspace_id=workspace_id,
        )
        .first()
    )
    if context is None:
        raise Problem(404, "TABLE_QUERY_NOT_FOUND", "Temporary table is unavailable")
    if context.expires_at <= now():
        raise Problem(410, "TABLE_QUERY_EXPIRED", "Temporary table has expired")
    if renew:
        context.expires_at = now() + TABLE_QUERY_TTL
    return context


def _save(request: Request, context: TableQueryContextRow, *fields: str) -> None:
    state = native_state(request)
    context.updated_by = state.actor
    context.save(using=state.alias, update_fields=[*fields, "expires_at", "updated_by"])


def _check_revision(context: TableQueryContextRow, revision: int) -> None:
    if context.revision != revision:
        raise Problem(409, "STALE_TABLE_QUERY", "Temporary table revision changed")


def create_table_query(request: Request, workspace_id: str, body: dict[str, Any]) -> dict[str, Any]:
    """Register a private table within the current workspace authorization and employee quota.

    Copy drafts in the database, write uploaded rows in batches, and check the client connection before commit.
    """
    authorize_workspace(request, workspace_id, Permission.VIEW)
    if "draft" in body:
        return _metadata(_from_draft(request, workspace_id, body["draft"]))
    prepared, size = prepare_temporary_rows(body["kind"], body["rows"])
    kind, prepared = pack_dataset_rows(body["kind"], prepared, size)
    context = _register(request, workspace_id, kind, size)
    _store(request, context.business_id, prepared)
    return _metadata(context)


# The DRF adapter passes the checked workspace, snapshot identity, and page as separate inputs.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def read_table_query(
    request: Request,
    workspace_id: str,
    query_id: str,
    revision: int,
    page: Page,
    filters: TableQueryFilters,
) -> dict[str, Any]:
    """Lock the current employee's temporary query and verify the revision; counting.

    Pagination read the same revision, and finally extend the context's validity within the transaction.
    """
    context = _locked_context(request, workspace_id, query_id)
    _check_revision(context, revision)
    items, total = _page(native_state(request).alias, context, page, filters)
    _save(request, context)
    return {**page.result(items, total), "revision": context.revision}


def replace_table_query(
    request: Request, workspace_id: str, query_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    """Lock the query revision first and then lock the employee to check the latest quota; whole-batch row replacement.

    Byte count update, and revision advancement commit in the same transaction.
    """
    context = _locked_context(request, workspace_id, query_id)
    _check_revision(context, body["revision"])
    kind = "DATASET_ROWS" if context.kind in SNAPSHOT_KINDS else context.kind
    prepared, size = prepare_temporary_rows(kind, body["rows"])
    alias = native_state(request).alias
    _quota(alias, context.user_id, size, replacing=context.business_id)
    context.kind, prepared = pack_dataset_rows(kind, prepared, size)
    delete_table_query_values(alias, [context.business_id])
    _store(request, context.business_id, prepared)
    context.byte_count = size
    context.revision += 1
    _save(request, context, "kind", "byte_count", "revision")
    return _metadata(context)


def delete_table_query(request: Request, workspace_id: str, query_id: str) -> None:
    """Lock the temporary query to delete by workspace and employee, delete the query's rows before the context.

    Keeping the lifecycles of different queries independent.
    """
    context = _locked_context(request, workspace_id, query_id, renew=False)
    alias = native_state(request).alias
    delete_table_query_values(alias, [context.business_id])
    context.delete(using=alias)


def register_native_sample(
    request: Request,
    workspace_id: str,
    binding: str,
    rows: list[dict[str, Any]],
) -> dict[str, Any]:
    """Register a redacted sample under the current employee's same temporary table quota."""
    prepared, size = prepare_http_sample(binding, rows)
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    context = _register(request, workspace_id, "HTTP_SAMPLE", size)
    _store(request, context.business_id, prepared)
    return _metadata(context)


# The DRF adapter passes the checked workspace, snapshot identity, and page as separate inputs.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def read_native_sample(
    request: Request,
    workspace_id: str,
    identifier: str,
    revision: int,
    page: Page,
    binding: str,
) -> dict[str, Any]:
    """Verify the revision of a bound redacted sample and query the specified page directly."""
    context = _locked_context(request, workspace_id, identifier)
    _check_revision(context, revision)
    rows, total = _page(
        native_state(request).alias,
        context,
        page,
        TableQueryFilters(),
        sample_binding=binding,
    )
    _save(request, context)
    return {**page.result(rows, total), "revision": context.revision}
