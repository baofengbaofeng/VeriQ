"""Resolve display labels only for subjects and targets in an already authorized audit page."""

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from django.db.models import Case, CharField, OuterRef, Q, Subquery, When

from srv.accounts.models import EmployeeRow
from srv.ai.models import AiProviderRow
from srv.core.models import PublishedRow
from srv.credentials.models import AuthAdapterRow, CredentialVersionRow
from srv.devices.models import RuntimeBindingRow
from srv.execution.models import ExecutionPlanRow, RunRow
from srv.quality.models import EvidenceConnectionRow, ManualExecutionRow, TestDefectRow
from srv.resources.models import RequirementDocumentRow, ResourceRow, ResourceVersionRow
from srv.workspaces.models import ServiceAccountRow, WorkspaceRow


@dataclass(frozen=True, slots=True)
class _Lookup:
    model: type[PublishedRow]
    label: str
    scoped: bool = True
    identifier: str = "business_id"


_EMPLOYEE = _Lookup(EmployeeRow, "display_name", scoped=False)
_WORKSPACE = _Lookup(WorkspaceRow, "name", scoped=False)
_DEVICE = _Lookup(RuntimeBindingRow, "runtime__name", identifier="runtime_id")
_SERVICE = _Lookup(ServiceAccountRow, "name")
_ACTOR_LOOKUPS = {"device": _DEVICE, "service": _SERVICE}
_RESOURCE = _Lookup(ResourceRow, "name")
_RUN = _Lookup(RunRow, "plan_sequence")
_TARGET_PREFIXES = {
    "credential.version.": _Lookup(CredentialVersionRow, "secret_ref"),
    "auth_adapter.": _Lookup(AuthAdapterRow, "configuration__kind"),
    "resource.": _RESOURCE,
    "dataset.": _RESOURCE,
    "test_defect.": _Lookup(TestDefectRow, "title"),
    "manual_test.": _Lookup(ManualExecutionRow, "title"),
    "execution_plan.": _Lookup(ExecutionPlanRow, "name"),
    "run.": _RUN,
    "mcp.execution.": _RUN,
    "runtime.": _DEVICE,
    "service_account.": _SERVICE,
    "ai.provider_": _Lookup(AiProviderRow, "config__name"),
    "workspace.evidence_connection.": _Lookup(EvidenceConnectionRow, "name"),
}
_TARGET_ACTIONS = {
    "resource.published": _Lookup(ResourceVersionRow, "resource__name"),
    "execution_plan.triggered": _RUN,
    "requirement.imported": _Lookup(RequirementDocumentRow, "key"),
    "workspace.member_updated": _EMPLOYEE,
    "workspace.member_removed": _EMPLOYEE,
    "user.created": _EMPLOYEE,
    "user.updated": _EMPLOYEE,
    "session.created": _EMPLOYEE,
    "session.logout": _EMPLOYEE,
    "password.changed": _EMPLOYEE,
    "password.reset": _EMPLOYEE,
}

type _Reference = tuple[_Lookup, str | None, str]


def audit_actor_name(alias: str) -> Case:
    """Use the same label sources for server-side option search and audit rows."""

    def name(lookup: _Lookup) -> Subquery:
        query = lookup.model.objects.using(alias).filter(
            **{lookup.identifier: OuterRef("actor_id")}
        )
        if lookup.scoped:
            query = query.filter(workspace_id=OuterRef("workspace_id"))
        return Subquery(query.values(lookup.label)[:1], output_field=CharField())

    return Case(
        *(When(category=source, then=name(lookup)) for source, lookup in _ACTOR_LOOKUPS.items()),
        default=name(_EMPLOYEE),
        output_field=CharField(),
    )


def _reference(
    lookup: _Lookup | None, workspace: str | None, identifier: str | None
) -> _Reference | None:
    if lookup is None or not identifier or (lookup.scoped and not workspace):
        return None
    return lookup, workspace if lookup.scoped else None, identifier


def _target_lookup(entry: dict[str, Any]) -> _Lookup | None:
    if entry["targetId"] == entry["workspaceId"]:
        return _WORKSPACE
    action = entry["action"]
    if action in _TARGET_ACTIONS:
        return _TARGET_ACTIONS[action]
    return next(
        (lookup for prefix, lookup in _TARGET_PREFIXES.items() if action.startswith(prefix)), None
    )


def _read_labels(alias: str, references: set[_Reference]) -> dict[_Reference, str]:
    groups: dict[_Lookup, dict[str | None, set[str]]] = defaultdict(lambda: defaultdict(set))
    for lookup, workspace, identifier in references:
        groups[lookup][workspace].add(identifier)

    labels = {}
    for lookup, workspaces in groups.items():
        query = lookup.model.objects.using(alias)
        ids = f"{lookup.identifier}__in"
        rows: Iterable[tuple[str, object, str | None]]
        if lookup.scoped:
            scope = Q()
            for workspace, identifiers in workspaces.items():
                scope |= Q(workspace_id=workspace, **{ids: identifiers})
            rows = query.filter(scope).values_list(lookup.identifier, lookup.label, "workspace_id")
        else:
            rows = (
                (identifier, label, None)
                for identifier, label in query.filter(**{ids: workspaces[None]}).values_list(
                    lookup.identifier, lookup.label
                )
            )
        for identifier, label, workspace in rows:
            if label:
                labels[lookup, workspace, identifier] = str(label)
    return labels


def add_audit_labels(alias: str, entries: list[dict[str, Any]]) -> None:
    """Enrich the selected page without querying free-form event data or private content."""
    references_by_entry = []
    for entry in entries:
        workspace = entry["workspaceId"]
        references_by_entry.append(
            {
                "workspaceName": _reference(_WORKSPACE, None, workspace),
                "actorName": _reference(
                    _ACTOR_LOOKUPS.get(entry["source"], _EMPLOYEE), workspace, entry["actorId"]
                ),
                "targetLabel": _reference(_target_lookup(entry), workspace, entry["targetId"]),
            }
        )
    labels = _read_labels(
        alias,
        {
            reference
            for fields in references_by_entry
            for reference in fields.values()
            if reference is not None
        },
    )
    for entry, references in zip(entries, references_by_entry, strict=True):
        entry.update({field: labels.get(key) if key else None for field, key in references.items()})
