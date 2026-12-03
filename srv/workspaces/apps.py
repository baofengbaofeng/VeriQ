"""The workspace app registers persistence models for role members, invitations, and service accounts.

Endpoints and permission policy read these facts from the same domain.
"""

from django.apps import AppConfig


class WorkspacesConfig(AppConfig):
    """The workspace registration entry provides a stable app label for member and invitation models.

    Service authorization models use it too, letting relation mappings identify the owning domain.
    """

    name = "srv.workspaces"
    label = "veriq_workspaces"
