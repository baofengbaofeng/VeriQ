"""Compute the inbox visible scope in MySQL, process pending notifications by the database clock.

Batch-read valid sessions and per-employee versions for multi-node subscriptions.
"""

from datetime import datetime

from django.db import DatabaseError, connections, transaction
from django.db.models import Exists, OuterRef, Q, QuerySet, Subquery
from django.db.models.functions import Now

from srv.accounts.models import EmployeeRow, SessionRow
from srv.agent.models import AgentTurnRow
from srv.notifications.models import InboxRow, NotificationEventRow, NotificationRow
from srv.operations.audit_context import audit_actor
from srv.persistence.django_orm import database_utc, lock_native_installation
from srv.workspaces.models import InvitationRow
from srv.workspaces.services.access_orm import active_memberships, view_policy_sql

_LOCK_NOT_AVAILABLE = 3572


def visible_events(
    alias: str, user_id: str | OuterRef, email: str | None = None
) -> QuerySet[NotificationEventRow]:
    """Limit run events and the person's completed Agent turns by the current membership policy.

    Supplement matching invitations by recipient email, and return a query that can be further composed.
    """
    membership = active_memberships(alias, user_id, OuterRef("workspace_id"))
    owned_turn = AgentTurnRow.objects.using(alias).filter(
        business_id=OuterRef("subject_id"),
        status="COMPLETED",
        session__user_id=user_id,
        session__workspace_id=OuterRef("workspace_id"),
    )
    has_view, has_role = view_policy_sql("workspace__role_policy", "member_role")
    visible = has_role & (
        Q(kind__in=("RUN_STARTED", "RUN_FINISHED")) | Q(kind="AGENT_REPLY", owns_turn=True)
    )
    if email is not None:
        invitation = InvitationRow.objects.using(alias).filter(
            business_id=OuterRef("subject_id"),
            workspace_id=OuterRef("workspace_id"),
            email=email,
        )
        visible |= Q(kind="WORKSPACE_INVITED") & Q(Exists(invitation))
    return (
        NotificationEventRow.objects.using(alias)
        .alias(
            member_role=Subquery(membership.values("role")[:1]),
            owns_turn=Exists(owned_turn),
            includes_view=has_view,
        )
        .filter(visible)
    )


def deliver_due(alias: str, current: datetime, actor: str) -> None:
    """Process at most one hundred pending notifications by database time within the installation transaction.

    Assign sequences to still-authorized employees, and mark suppressed entries that lost authorization.
    """
    notices = NotificationRow.objects.using(alias)
    pending = list(
        notices.filter(
            has_sequence=False, has_suppressed_at=False, deliver_at__lte=current
        ).order_by("deliver_at", "business_id")[:100]
    )
    if not pending:
        return
    employee = EmployeeRow.objects.using(alias).filter(
        business_id=OuterRef("user_id"), disabled=False
    )
    scope = visible_events(alias, OuterRef(OuterRef("user_id"))).filter(kind="AGENT_REPLY")
    allowed = set(
        notices.filter(
            pk__in=[row.pk for row in pending], event_id__in=Subquery(scope.values("business_id"))
        )
        .filter(Exists(employee))
        .values_list("pk", flat=True)
    )
    notices.filter(pk__in=[row.pk for row in pending if row.pk not in allowed]).update(
        has_suppressed_at=True,
        suppressed_at=current,
        updated_by=actor,
    )
    recipients = {row.user_id for row in pending if row.pk in allowed}
    if not recipients:
        return
    inboxes = InboxRow.objects.using(alias)
    states = {state.user_id: state for state in inboxes.filter(user_id__in=recipients)}
    missing = recipients - states.keys()
    if missing:
        inboxes.bulk_create(
            [
                InboxRow(
                    user_id=identity, sequence=0, revision=0, created_by=actor, updated_by=actor
                )
                for identity in sorted(missing)
            ]
        )
        states.update((state.user_id, state) for state in inboxes.filter(user_id__in=missing))
    delivered = []
    for row in pending:
        if row.pk in allowed:
            state = states[row.user_id]
            state.sequence += 1
            state.revision += 1
            state.updated_by = actor
            row.sequence = state.sequence
            row.has_sequence = True
            row.updated_by = actor
            delivered.append(row)
    inboxes.bulk_update(list(states.values()), ["sequence", "revision", "updated_by"])
    notices.bulk_update(delivered, ["sequence", "has_sequence", "updated_by"])


def poll_native_notification_delivery(alias: str) -> None:
    """When due notifications exist, try to acquire the non-waiting installation lock.

    A busy lock is left for the next poll, and on success deliver by database clock and close the current connection.
    """
    try:
        pending = NotificationRow.objects.using(alias).filter(
            has_sequence=False,
            has_suppressed_at=False,
            deliver_at__lte=Now(),
        )
        if pending.exists():
            try:
                with transaction.atomic(using=alias):
                    lock_native_installation(alias, nowait=True)
                    deliver_due(alias, database_utc(alias), audit_actor())
            except DatabaseError as error:
                if not error.args or error.args[0] != _LOCK_NOT_AVAILABLE:
                    raise
    finally:
        connections[alias].close()


def poll_native_notification_revisions(
    alias: str,
    session_ids: tuple[str, ...],
) -> tuple[dict[str, str], dict[str, str]]:
    """In the same read transaction, verify that subscribed sessions have not expired and employees are still enabled.

    Batch-read versions by employee so the watcher can end the corresponding expired connections.
    """
    try:
        with transaction.atomic(using=alias):
            candidates = EmployeeRow.objects.using(alias).filter(disabled=False)
            sessions = SessionRow.objects.using(alias).filter(
                business_id__in=session_ids,
                expires_at__gt=Now(),
                user_id__in=Subquery(candidates.values("business_id")),
            )
            active = dict(sessions.values_list("business_id", "user_id"))
            states = InboxRow.objects.using(alias).filter(user_id__in=set(active.values()))
            return active, {
                user_id: str(revision)
                for user_id, revision in states.values_list("user_id", "revision")
            }
    finally:
        connections[alias].close()
