"""Locate collections from formal operations and response components.

This prevents public interfaces without a list prefix from omitting the same pagination contract.
"""

from srv.core.validation import api_document


def test_all_persisted_collections_declare_page_size_search_and_totals():
    """Check list defaults, maximum page size, searchable fields, and final-page totals item by item.

    Independently verify run artifacts and audit collections.
    """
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
