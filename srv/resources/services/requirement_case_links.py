"""Associate exact requirement evidence with published case versions and compute change impact."""

from hashlib import sha256
import json
from typing import Any
from uuid import uuid4

from django.db.models import Exists, OuterRef, Q
from django.db.models.functions import Lower

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.services.run_queries_orm import latest_case_evidence
from srv.operations.domain_audit_orm import record_domain_audit
from srv.quality.manual_executions import latest_manual_case_evidence
from srv.resources.models import RequirementCaseLinkRow, RequirementDocumentRow, ResourceVersionRow
from srv.resources.services.requirement_documents import get_requirement_document
from srv.transport.pagination import Page
from srv.workspaces.services.access_orm import authorize_workspace_member


def _source_value(document: dict[str, Any], locator: dict[str, Any]) -> str | None:
    source = document["source"]
    if "line" in locator:
        return next(
            (row["text"] for row in source.get("lines", ()) if row["line"] == locator["line"]), None
        )
    for sheet in source.get("worksheets", ()):
        if locator["sheet"] == sheet["sheet"]:
            return next(
                (row[locator["cell"]] for row in sheet["rows"] if locator["cell"] in row), None
            )
    return None


def _hash(text: str) -> str:
    return sha256(text.encode("utf-8")).hexdigest()


def _projection(
    row: RequirementCaseLinkRow, version: ResourceVersionRow, document: dict[str, Any]
) -> dict[str, Any]:
    locator = json.loads(row.source_location)
    value = _source_value(document, locator)
    if row.document_id == document["documentId"]:
        status = "LINKED"
    elif value is not None and _hash(value) == row.expectation_hash:
        status = "UNCHANGED"
    else:
        status = "RETEST"
    return {
        "id": row.business_id,
        "documentId": row.document_id,
        "caseVersionId": row.case_version_id,
        "caseName": version.resource.name,
        "version": version.version_no,
        "location": locator,
        "status": status,
    }


def list_requirement_case_links(
    alias: str, workspace: str, document_id: str, page: Page
) -> dict[str, Any]:
    """Page traceability links from this or a previous revision and compare the located text."""
    document = get_requirement_document(alias, workspace, document_id)
    siblings = (
        RequirementDocumentRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            key=document["key"],
            revision__lte=document["revision"],
            deleted=False,
        )
        .values("business_id")
    )
    records = RequirementCaseLinkRow.objects.using(alias).filter(
        workspace_id=workspace, document_id__in=siblings, deleted=False
    )
    replaced = RequirementCaseLinkRow.objects.using(alias).filter(
        workspace_id=workspace,
        document_id=document["documentId"],
        case_version_id=OuterRef("case_version_id"),
        source_location=OuterRef("source_location"),
        deleted=False,
    )
    records = records.filter(Q(document_id=document["documentId"]) | ~Exists(replaced))
    if page.q:
        needle = page.q.lower()
        cases = (
            ResourceVersionRow.objects.using(alias)
            .filter(workspace_id=workspace, kind="CASE")
            .alias(search_name=Lower("resource__name"), search_key=Lower("resource__key"))
            .filter(Q(search_name__contains=needle) | Q(search_key__contains=needle))
            .values("business_id")
        )
        records = records.filter(case_version_id__in=cases)
    total = records.count()
    start = (page.page - 1) * page.size
    links = (
        list(records.order_by(*page.ordering())[start : start + page.size]) if start < total else []
    )
    return page.result(_linked_case_evidence(alias, workspace, document, links), total)


def _linked_case_evidence(
    alias: str, workspace: str, document: dict[str, Any], links: list[RequirementCaseLinkRow]
) -> list[dict[str, Any]]:
    versions = (
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            business_id__in=[link.case_version_id for link in links],
            kind="CASE",
        )
        .select_related("resource")
        .in_bulk(field_name="business_id")
    )
    automated = latest_case_evidence(alias, workspace, list(versions))
    manual = latest_manual_case_evidence(alias, workspace, document["documentId"], list(versions))
    items = []
    for link in links:
        version_id = link.case_version_id
        projected = _projection(link, versions[version_id], document)
        if result := automated.get(version_id):
            projected["automatedEvidence"] = result
        if result := manual.get(version_id):
            projected["manualEvidence"] = result
        items.append(projected)
    return items


def requirement_case_target(
    alias: str, workspace: str, document_id: str, data: dict[str, Any]
) -> tuple[dict[str, Any], ResourceVersionRow, str, str]:
    """Verify the exact source and available case for a preview or application."""
    document = get_requirement_document(alias, workspace, document_id)
    locator = data["location"]
    value = _source_value(document, locator)
    encoded = json.dumps(locator, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    if value is None or len(encoded) > 255:
        raise Problem(
            422, "REQUIREMENT_LOCATION_INVALID", "The location is not in this requirement revision"
        )
    version = (
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace,
            business_id=data["caseVersionId"].lower(),
            kind="CASE",
            resource__kind="CASE",
        )
        .exclude(resource__status="ARCHIVED")
        .select_related("resource")
        .first()
    )
    if version is None:
        raise Problem(404, "CASE_VERSION_NOT_FOUND", "Published case version not found")
    return document, version, encoded, _hash(value)


def link_requirement_case(
    alias: str, workspace: str, employee: str, document_id: str, data: dict[str, Any]
) -> dict[str, Any]:
    """Link one existing source location to a published case and audit the first successful association."""
    document, version, encoded, digest = requirement_case_target(
        alias, workspace, document_id, data
    )
    actor = f"USER:{employee}"
    row, created = RequirementCaseLinkRow.objects.using(alias).get_or_create(
        workspace_id=workspace,
        document_id=document["documentId"],
        case_version_id=version.business_id,
        source_location=encoded,
        defaults={
            "business_id": str(uuid4()),
            "expectation_hash": digest,
            "created_by": actor,
            "updated_by": actor,
        },
    )
    if created:
        record_domain_audit(
            alias,
            actor,
            "requirement.case_linked",
            row.business_id,
            actor_id=employee,
            workspace_id=workspace,
        )
    return _projection(row, version, document)


def unlink_requirement_case(
    alias: str, workspace: str, employee: str, document_id: str, link_id: str
) -> None:
    """Remove one source relationship and audit its unique identity in the write transaction."""
    authorize_workspace_member(alias, employee, workspace, Permission.EDIT, write=True)
    row = (
        RequirementCaseLinkRow.objects.using(alias)
        .select_for_update()
        .filter(
            business_id=link_id.lower(),
            workspace_id=workspace,
            document_id=document_id.lower(),
            document__workspace_id=workspace,
            document__deleted=False,
            deleted=False,
        )
        .first()
    )
    if row is None:
        raise Problem(404, "REQUIREMENT_CASE_LINK_NOT_FOUND", "Requirement case link not found")
    row.delete(using=alias)
    record_domain_audit(
        alias,
        f"USER:{employee}",
        "requirement.case_unlinked",
        row.business_id,
        actor_id=employee,
        workspace_id=workspace,
    )
