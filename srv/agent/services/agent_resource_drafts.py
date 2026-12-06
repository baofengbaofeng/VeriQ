"""Constrain conversation resource configuration to bounded, reviewable drafts.

Both candidates and confirmation reuse current workspace authorization and resource domain services.
"""

from typing import Any

from django.db.models import OuterRef, Q, Subquery
from jsonschema import ValidationError

from srv.agent.services.agent_context import UUID_IN_TEXT
from srv.agent.services.resource_proposal import CONFIGURABLE_KINDS, MAX_RESOURCE_PROPOSAL_BYTES
from srv.ai.services.output_policy import sanitize
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.resources.services.resource import asset_references, check_document
from srv.resources.services.resource_queries import get_workspace_draft, workspace_resources

RESOURCE_ACTION = "SAVE_RESOURCE_DRAFT"
MAX_DISCOVERY_RESULTS = 8
MAX_DRAFT_PROJECTION_BYTES = 2500


def _invalid() -> Problem:
    """Return a stable error when model input does not match the resource configuration tool shape.

    Invalid documents or unknown-field values are never sent back to the provider.
    """
    return Problem(
        422, "AGENT_RESOURCE_INVALID", "Choose a supported draft and review its full configuration"
    )


def draft_content_is_model_safe(content: dict[str, Any]) -> bool:
    """Connected datasets contain credentials and endpoints.

    Sensitive fields elsewhere may also carry raw business data, so the resource editor handles them
    separately.
    """
    return bool(
        content["document"].get("source", {}).get("kind") != "HTTP" and sanitize(content) == content
    )


def _candidate_ids(context: dict[str, Any]) -> tuple[set[str], set[str]]:
    """Confirm choices only from projected resource metadata and IDs the employee explicitly named.

    Full text retained from other turns cannot expand the provider's candidate scope.
    """
    explicit = {match.lower() for match in UUID_IN_TEXT.findall(context.get("request", ""))}
    catalog = context.get("configurationCatalog", {})
    resources = {item["resourceId"] for item in catalog.values()}
    versions = {a["versionId"] for a in context["assets"]}
    versions.update(item["versionId"] for item in catalog.values() if "versionId" in item)
    return resources | explicit, versions | explicit | set(
        context.get("configurationDraftVersions", [])
    )


def _draft_projection(content: dict[str, Any]) -> dict[str, Any]:
    """Exact lookup projects only configuration structure; suite members may be shared fully.

    Dataset row values, case parameters, and other draft fields stay in domain services.
    """
    kind, doc = content["kind"], content["document"]
    if kind == "SUITE" and len(canonical_bytes(content)) <= MAX_DRAFT_PROJECTION_BYTES:
        return {"content": content}
    if kind == "DATASET":
        fields = doc.get("fields", doc.get("columns", {}))
        rows = doc.get("source", {}).get("rows", doc.get("rows", []))
        return {
            "shape": doc.get("shape", "TABLE"),
            "fields": dict[str, Any](list(fields.items())[:16]),
            "rowCount": len(rows),
        }
    if kind in {"CASE", "FLOW"}:
        return {
            "steps": [{"id": step["id"], "action": step["action"]} for step in doc["steps"][:12]]
        }
    return {}


def _exact_draft_projection(
    alias: str, workspace_id: str, rid: str, context: dict[str, Any], protected: set[str]
) -> dict[str, Any]:
    """Recheck the workspace and protected values for the exactly selected draft.

    Configuration structure is delivered only within the currently allowed projection limit.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.resource_references_orm import require_active_draft_references

    content = get_workspace_draft(alias, workspace_id, rid).document_json
    if not draft_content_is_model_safe(content) or sanitize(content, protected) != content:
        return {}
    projection = _draft_projection(content)
    if len(canonical_bytes(projection)) > MAX_DRAFT_PROJECTION_BYTES:
        return {}
    if "content" in projection:
        require_active_draft_references(alias, workspace_id, content)
        context.setdefault("configurationDraftVersions", []).extend(
            identifier for identifier, _ in asset_references(content)
        )
    return projection


def find_configuration(
    alias: str,
    workspace_id: str,
    arguments: dict[str, Any],
    context: dict[str, Any],
    protected: set[str],
) -> dict[str, Any]:
    """Read a bounded catalog by authorized workspace, kind, and literal keyword.

    Only the redacted resources and published IDs actually shown to the model are remembered.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceDraftRow

    drafts = ResourceDraftRow.objects.using(alias).filter(
        workspace_id=workspace_id, resource_id=OuterRef("business_id")
    )
    query = (
        workspace_resources(alias, workspace_id)
        .exclude(status="ARCHIVED")
        .annotate(draft_revision=Subquery(drafts.values("revision")[:1]))
    )
    if "kind" in arguments:
        query = query.filter(kind=arguments["kind"])
    if "query" in arguments:
        term = arguments["query"].strip()
        query = query.filter(Q(key__contains=term) | Q(name__contains=term))
    if "resourceId" in arguments:
        query = query.filter(business_id=arguments["resourceId"].lower())
    rows = query.order_by("kind", "key", "business_id").values_list(
        "business_id",
        "kind",
        "key",
        "name",
        "latest_version_id",
        "has_latest_version_id",
        "draft_revision",
    )[:MAX_DISCOVERY_RESULTS]
    items = [
        {
            "resourceId": identifier,
            "kind": kind,
            "key": key,
            "name": name,
            **({"versionId": version} if has_version else {}),
            **({"revision": revision} if revision is not None else {}),
        }
        for identifier, kind, key, name, version, has_version, revision in rows
    ]
    filtered = sanitize({"items": items}, protected)
    if not isinstance(filtered, dict):
        return {"items": []}
    result: dict[str, Any] = {
        "items": [
            item
            for item in filtered["items"]
            if isinstance(item, dict) and UUID_IN_TEXT.fullmatch(item["resourceId"])
        ]
    }
    catalog = context.setdefault("configurationCatalog", {})
    for item in result["items"]:
        catalog[item["resourceId"]] = item
    if (
        "resourceId" in arguments
        and result["items"]
        and "revision" in result["items"][0]
        and result["items"][0]["kind"] in CONFIGURABLE_KINDS
    ):
        result["draft"] = _exact_draft_projection(
            alias, workspace_id, result["items"][0]["resourceId"], context, protected
        )
    return result


def validate_draft_candidate(value: object, context: dict[str, Any] | None) -> dict[str, Any]:
    """Validate the pending draft contract, document shape, and references the model actually saw."""
    if not isinstance(value, dict) or value.get("type") != RESOURCE_ACTION:
        raise _invalid()
    try:
        if len(canonical_bytes(value)) > MAX_RESOURCE_PROPOSAL_BYTES:
            raise _invalid()
        validate_api("AgentProposal", value)
    except (ValidationError, ValueError, RecursionError):
        raise _invalid() from None
    resource = value["resource"]
    kind, content = resource["kind"], resource["content"]
    check_document(kind, content)
    if not resource["name"].strip() or not draft_content_is_model_safe(content):
        raise _invalid()
    if context is not None:
        resources, versions = _candidate_ids(context)
        if value.get("resourceId", "").lower() not in resources and "resourceId" in value:
            raise _invalid()
        if any(vid not in versions for vid, _ in asset_references(content)):
            raise _invalid()
    return value
