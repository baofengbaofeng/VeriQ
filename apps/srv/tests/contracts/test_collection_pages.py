"""从正式操作及响应组件定位集合，防止非 list 前缀的公开接口遗漏相同的分页契约。"""

from veriq_server.validation import api_document


def test_all_persisted_collections_declare_page_size_search_and_totals():
    """逐项检查列表默认值、最大页容量、可检索字段和末页总数，独立核对运行制品与审计集合。"""
    document = api_document()
    schemas = document["components"]["schemas"]
    checked = set()
    for operations in document["paths"].values():
        operation = operations.get("get", {})
        name = operation.get("operationId", "")
        if not name.startswith("list") and name not in {"getWorkspaceAudit", "getAttemptArtifacts"}:
            continue
        params = {
            param["name"]: param["schema"]
            for param in operation["parameters"]
            if param["in"] == "query"
        }
        assert {"page", "size", "q"} <= params.keys(), name
        assert not {"cursor", "limit", "after"} & params.keys(), name
        assert params["page"]["default"] == 1
        assert params["size"]["default"] == 25 and params["size"]["maximum"] == 100
        ref = operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"]
        data = schemas[ref.rsplit("/", 1)[1]]["properties"]["data"]
        if "$ref" in data:
            data = schemas[data["$ref"].rsplit("/", 1)[1]]
        if "$ref" not in data:
            assert {"page", "size", "items", "total", "totalPages"} <= set(data["required"]), name
        checked.add(name)
    assert {"listResourceVersionOptions", "getWorkspaceAudit", "getAttemptArtifacts"} <= checked
