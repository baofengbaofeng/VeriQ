"""Read and merge only the current employee's preferences within native request transactions."""

from typing import Any
from zoneinfo import available_timezones

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.models import UserPreferencesRow
from srv.accounts.request_audit import record_request_employee_audit
from srv.core.problem import Problem
from srv.transport.native_control import NativeAPIView, native_employee, native_state
from srv.transport.serializers import RequestSerializer
from srv.transport.sorting import PREFERENCE_FIELDS, parse_sort

_TIME_ZONES = available_timezones()


class _Changes(RequestSerializer[Any]):
    language = serializers.ChoiceField(choices=("zh", "en"), required=False)
    theme = serializers.ChoiceField(choices=("light", "dark"), required=False)
    timeZone = serializers.CharField(required=False, trim_whitespace=False, max_length=100)
    tableSort = serializers.JSONField(required=False)


class AccountPreferences(NativeAPIView):
    """The owner comes exclusively from the verified session or employee OAuth grant."""

    body_limit = 4096

    def get(self, request: Request) -> Response:
        """The account has no overrides until the first selection."""
        owner = native_employee(request).business_id
        row = (
            UserPreferencesRow.objects.using(native_state(request).alias)
            .filter(user_id=owner)
            .first()
        )
        return Response(
            row.preferences if row else {"sorts": {}}, headers={"Cache-Control": "no-store"}
        )

    def patch(self, request: Request) -> Response:
        """Merge one change without replacing other tables or preferences from concurrent sessions."""
        changes = self.body(request, "PreferencePatch", _Changes)
        if "timeZone" in changes and changes["timeZone"] not in _TIME_ZONES:
            raise Problem(400, "INVALID_REQUEST", "Unknown time zone")
        selection = changes.pop("tableSort", None)
        if selection:
            table, value = selection["table"], selection["sort"]
            if table not in PREFERENCE_FIELDS:
                raise Problem(400, "INVALID_SORT", "Unknown table")
            terms = parse_sort(value or None, PREFERENCE_FIELDS[table])
            if table in {"events", "databaseEvidence", "planDevices"} and len(terms) > 1:
                raise Problem(400, "INVALID_SORT", "Only one header can be selected")
        state = native_state(request)
        owner = native_employee(request).business_id
        rows = UserPreferencesRow.objects.using(state.alias)
        row = rows.select_for_update().filter(user_id=owner).first()
        preferences = row.preferences if row else {"sorts": {}}
        preferences.update(changes)
        if selection:
            if selection["sort"]:
                preferences["sorts"][selection["table"]] = selection["sort"]
            else:
                preferences["sorts"].pop(selection["table"], None)
        if row:
            rows.filter(pk=row.pk).update(preferences=preferences, updated_by=state.actor)
        else:
            rows.create(
                user_id=owner,
                preferences=preferences,
                created_by=state.actor,
                updated_by=state.actor,
            )
        record_request_employee_audit(request, "account.preferences.update", owner)
        return Response(preferences, headers={"Cache-Control": "no-store"})
