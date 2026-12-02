"""私有临时表在当前工作区授权和单一修订锁下查询、替换及回收。"""

import json
from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db import connections
from django.db.models import (
    BinaryField,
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
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import (
    EmployeeRow,
    ResourceDraftRow,
    ResourceRow,
    TableQueryContextRow,
    TableQueryValueRow,
)
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page, argument
from .service import Problem, now, stamp
from .services.dataset_preview import preflight_dataset
from .services.editor_choices import scope_filters
from .services.table_query import (
    DRAFT_DATASET,
    PACKED_DATASET,
    TABLE_QUERY_BODY_LIMIT,
    TABLE_QUERY_BYTES,
    TABLE_QUERY_TTL,
    pack_dataset_rows,
    prepare_http_sample,
    prepare_temporary_rows,
)
from .workspace_drf import authorize_workspace

_SNAPSHOT_KINDS = {DRAFT_DATASET, PACKED_DATASET}
_DRAFT_ROWS_PATH = "$.document.source.rows"


class _Preview(serializers.Serializer[Any]):
    dataset = serializers.DictField()
    columns = serializers.ListField()


class _Create(serializers.Serializer[Any]):
    kind = serializers.CharField()
    rows = serializers.ListField(required=False)
    draft = serializers.DictField(required=False)


class _Replace(serializers.Serializer[Any]):
    revision = serializers.IntegerField()
    rows = serializers.ListField()


def _metadata(context: TableQueryContextRow) -> dict[str, Any]:
    return {
        "id": context.business_id,
        "revision": context.revision,
        "expiresAt": stamp(context.expires_at),
    }


def _drop_values(alias: str, identifiers: list[str]) -> None:
    TableQueryValueRow.objects.using(alias).filter(query_id__in=identifiers).delete()


def _prune_owner(alias: str, user_id: str) -> None:
    expired = TableQueryContextRow.objects.using(alias).filter(
        user_id=user_id, expires_at__lte=now()
    )
    identifiers = list(
        expired.select_for_update(skip_locked=True)
        .order_by("expires_at", "business_id")
        .values_list("business_id", flat=True)[:100]
    )
    if identifiers:
        _drop_values(alias, identifiers)
        expired.filter(business_id__in=identifiers).delete()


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
    _prune_owner(state.alias, user_id)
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
    drafts = ResourceDraftRow.objects.using(state.alias)
    resource_id = source["resourceId"]
    revision = source["revision"]
    kind = (
        ResourceRow.objects.using(state.alias)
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
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    context = _register(request, workspace_id, DRAFT_DATASET, size)
    # ORM 不支持 INSERT SELECT。复用已锁定的修订并直接在同一连接内复制 JSON。
    with connections[state.alias].cursor() as cursor:
        cursor.execute(
            """INSERT INTO veriq_table_query_rows
               (query_id, row_id, position, value, search_text, created_by, updated_by)
               SELECT %s, 'rows', 0, JSON_EXTRACT(document_json, %s), '', %s, %s
               FROM veriq_resource_drafts
               WHERE workspace_id=%s AND resource_id=%s AND revision=%s""",
            [
                context.business_id,
                _DRAFT_ROWS_PATH,
                state.actor,
                state.actor,
                workspace_id,
                resource_id,
                revision,
            ],
        )
    return context


def _snapshot_page(alias: str, context: TableQueryContextRow, page: Page) -> tuple[list[Any], int]:
    """快照正文不离开 MySQL，先搜索计数或缩小 JSON 范围，再展开当前页。"""
    saved = context.kind == DRAFT_DATASET
    offset = (page.page - 1) * page.size
    columns = (
        "position FOR ORDINALITY, value JSON PATH '$', search_text MEDIUMTEXT PATH '$.key'"
        if saved
        else (
            "position FOR ORDINALITY, row_id VARCHAR(160) CHARACTER SET utf8mb4 "
            "COLLATE utf8mb4_bin PATH '$[0]', value JSON PATH '$[1]', "
            "search_text MEDIUMTEXT PATH '$[2]'"
        )
    )
    where = "WHERE snapshot.query_id=%s AND snapshot.row_id='rows'"
    narrowed = "snapshot.value" if page.q else "JSON_EXTRACT(snapshot.value, %s)"
    expanded = (
        "FROM veriq_table_query_rows AS snapshot "
        f"JOIN JSON_TABLE({narrowed}, '$[*]' COLUMNS({columns})) AS items ON TRUE"
    )
    with connections[alias].cursor() as cursor:
        if page.q:
            where += " AND LOWER(CAST(items.search_text AS CHAR)) LIKE %s ESCAPE '/'"
            escaped = page.q.lower().replace("/", "//").replace("%", "/%").replace("_", "/_")
            matches = [context.business_id, f"%{escaped}%"]
            cursor.execute(f"SELECT COUNT(*) {expanded} {where}", matches)
            params: list[Any] = matches
            ordinal_offset = 0
            limit = " LIMIT %s OFFSET %s"
            pagination = [page.size, offset]
        else:
            cursor.execute(
                "SELECT JSON_LENGTH(value) FROM veriq_table_query_rows "
                "WHERE query_id=%s AND row_id='rows'",
                [context.business_id],
            )
            params = [f"$[{offset} to {offset + page.size - 1}]", context.business_id]
            ordinal_offset = offset
            limit = ""
            pagination = []
        count = cursor.fetchone()
        total = int(count[0]) if count else 0
        if offset >= total:
            return [], total
        position = "items.position + %s - 1"
        if saved:
            selected = (
                f"CAST({position} AS CHAR), JSON_OBJECT('row', items.value, 'index', {position})"
            )
            params = [ordinal_offset, ordinal_offset, *params]
        else:
            selected = "items.row_id, items.value"
        cursor.execute(
            f"SELECT {selected} {expanded} {where} ORDER BY items.position{limit}",
            [*params, *pagination],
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
        if type(step_count) is not int or index >= step_count:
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


def _page(
    alias: str,
    context: TableQueryContextRow,
    page: Page,
    field: str | None,
    index: int | None,
    exact: str | None,
    row_type: str | None,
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
    if row_type is not None and (context.kind != "FORM_ROWS" or not 1 <= len(row_type) <= 64):
        raise Problem(
            400, "INVALID_FILTER", "Row type requires a form-row context and 1–64 characters"
        )
    editor = context.kind == "EDITOR_CHOICES"
    if not editor and (field is not None or index is not None or exact is not None):
        raise Problem(400, "INVALID_FILTER", "Choice filters require an editor context")
    if context.kind in _SNAPSHOT_KINDS:
        return _snapshot_page(alias, context, page)
    values = TableQueryValueRow.objects.using(alias).filter(query_id=context.business_id)
    if context.kind == "HTTP_SAMPLE":
        values = values.exclude(row_id="binding")
    if editor:
        values = _choice_rows(values, field, index, exact)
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
    rows = values.order_by("position").values_list("row_id", "value")[offset : offset + page.size]
    return [
        {"id": identifier, "value": value[2] if editor else value} for identifier, value in rows
    ], total


class _TableQueryAPIView(NativeAPIView):
    body_limit = TABLE_QUERY_BODY_LIMIT
    lock_installation_on_write = False
    # Once a waiter holds the revision lock it must see the matching committed rows and quota.
    read_committed = True


class TableImportPreview(_TableQueryAPIView):
    def post(self, request: Request, workspace_id: str) -> Response:
        body = self.body(request, "TableImportPreviewRequest", _Preview)
        authorize_workspace(request, workspace_id, Permission.VIEW)
        return Response(preflight_dataset(body["dataset"], body["columns"]))


class TableQueryCollection(_TableQueryAPIView):
    cancel_uncommitted_on_disconnect = True

    def post(self, request: Request, workspace_id: str) -> Response:
        body = self.body(request, "TableQueryCreate", _Create)
        authorize_workspace(request, workspace_id, Permission.VIEW)
        if "draft" in body:
            context = _from_draft(request, workspace_id, body["draft"])
        else:
            prepared, size = prepare_temporary_rows(body["kind"], body["rows"])
            kind, prepared = pack_dataset_rows(body["kind"], prepared, size)
            context = _register(request, workspace_id, kind, size)
            _store(request, context.business_id, prepared)
        return Response(_metadata(context), status=201)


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


def register_native_sample(
    request: Request,
    workspace_id: str,
    binding: str,
    rows: list[dict[str, Any]],
) -> dict[str, Any]:
    """以当前员工的同一临时表配额登记脱敏样本。"""
    prepared, size = prepare_http_sample(binding, rows)
    if size > TABLE_QUERY_BYTES:
        raise Problem(413, "BODY_TOO_LARGE", "Temporary table exceeds its size limit")
    context = _register(request, workspace_id, "HTTP_SAMPLE", size)
    _store(request, context.business_id, prepared)
    return _metadata(context)


def read_native_sample(
    request: Request,
    workspace_id: str,
    identifier: str,
    revision: int,
    page: Page,
    binding: str,
) -> dict[str, Any]:
    """对已绑定脱敏样本核对修订并直接查询指定页。"""
    context = _locked_context(request, workspace_id, identifier)
    _check_revision(context, revision)
    rows, total = _page(
        native_state(request).alias,
        context,
        page,
        None,
        None,
        None,
        None,
        sample_binding=binding,
    )
    _save(request, context)
    return {**page.result(rows, total), "revision": context.revision}


class TableQueryDetail(_TableQueryAPIView):
    def get(self, request: Request, workspace_id: str, query_id: str) -> Response:
        args = DjangoQueryArguments(request.query_params)
        revision = argument(args, "revision")
        if (
            revision is None
            or not revision.isascii()
            or not revision.isdecimal()
            or len(revision) > 16
            or int(revision) < 1
        ):
            raise Problem(400, "INVALID_FILTER", "A positive table revision is required")
        index = argument(args, "stepIndex")
        if index is not None and (
            not index.isascii() or not index.isdecimal() or len(index) > 6 or int(index) > 500000
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid step index")
        exact = argument(args, "exactChoice")
        if exact is not None and not 1 <= len(exact) <= 65535:
            raise Problem(400, "INVALID_FILTER", "Invalid exact choice")
        page = Page.read(args)
        field, row_type = argument(args, "choiceField"), argument(args, "rowType")
        context = _locked_context(request, workspace_id, query_id)
        _check_revision(context, int(revision))
        items, total = _page(
            native_state(request).alias,
            context,
            page,
            field,
            int(index) if index is not None else None,
            exact,
            row_type,
        )
        _save(request, context)
        return Response({**page.result(items, total), "revision": context.revision})

    def put(self, request: Request, workspace_id: str, query_id: str) -> Response:
        body = self.body(request, "TableQueryReplace", _Replace)
        context = _locked_context(request, workspace_id, query_id)
        _check_revision(context, body["revision"])
        kind = "DATASET_ROWS" if context.kind in _SNAPSHOT_KINDS else context.kind
        prepared, size = prepare_temporary_rows(kind, body["rows"])
        alias = native_state(request).alias
        _quota(alias, context.user_id, size, replacing=context.business_id)
        context.kind, prepared = pack_dataset_rows(kind, prepared, size)
        _drop_values(alias, [context.business_id])
        _store(request, context.business_id, prepared)
        context.byte_count = size
        context.revision += 1
        _save(request, context, "kind", "byte_count", "revision")
        return Response(_metadata(context))

    def delete(self, request: Request, workspace_id: str, query_id: str) -> Response:
        context = _locked_context(request, workspace_id, query_id, renew=False)
        alias = native_state(request).alias
        _drop_values(alias, [context.business_id])
        context.delete(using=alias)
        return Response(status=204)


def table_query_views() -> dict[tuple[str, str], Callable[..., Response]]:
    detail = TableQueryDetail.as_view()
    return {
        ("table-import-preview", "POST"): TableImportPreview.as_view(),
        ("table-queries", "POST"): TableQueryCollection.as_view(),
        ("table-query", "GET"): detail,
        ("table-query", "PUT"): detail,
        ("table-query", "DELETE"): detail,
    }
