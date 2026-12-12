"""Read-only fixture data for the Web component preview."""

from django.http import HttpRequest, JsonResponse

from srv.config.published_http import routing_error
from srv.core.problem import Problem
from srv.transport.native_control import DjangoQueryArguments
from srv.transport.pagination import Page, enums

_EXAMPLES = (
    ("Checkout", "结账流程"),
    ("Synchronization", "数据同步"),
    ("Notification delivery", "消息投递"),
)
_ROWS = tuple(
    {
        "id": f"DEMO-{number:02d}",
        "name": f"{english} {number:02d}",
        "nameZh": f"{chinese} {number:02d}",
        "status": "READY" if number % 2 else "PAUSED",
    }
    for number in range(1, 37)
    for english, chinese in (_EXAMPLES[(number - 1) % len(_EXAMPLES)],)
)


def preview_data(request: HttpRequest) -> JsonResponse:
    """Search and page the fixed fixture rows without accessing application data."""
    if request.method != "GET":
        response = routing_error(request, status=405)
        response["Allow"] = "GET"
        return response
    headers = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
    args = DjangoQueryArguments(request.GET)
    try:
        page = Page.read(args, "preview")
        statuses = enums(args, "status", {"READY", "PAUSED"})
    except Problem as error:
        return JsonResponse(
            {"code": error.code, "message": error.message}, status=error.status, headers=headers
        )
    query = page.q.casefold()
    matched = [
        row
        for row in _ROWS
        if (not statuses or row["status"] in statuses)
        and any(query in row[key].casefold() for key in ("id", "name", "nameZh"))
    ]
    if page.sort:
        matched.sort(key=lambda row: row["status"], reverse=page.sort[0] == "-status")
    offset = (page.page - 1) * page.size
    return JsonResponse(
        {"data": page.result(matched[offset : offset + page.size], len(matched))},
        headers=headers,
    )
