"""The notifications app registers events, notification entries, and inbox state.

Deriving the list projection visible to current recipients from committed events.
"""

from django.apps import AppConfig


class NotificationsConfig(AppConfig):
    """The notification domain app configuration gives model identity to events and inbox records.

    Notification transport and queries share the same registration scope.
    """

    name = "srv.notifications"
    label = "veriq_notifications"
