"""Accounts app registers Django models for employees, grants, passwords, sessions, and reset tokens.

These models cover the employee identity lifecycle.
"""

from django.apps import AppConfig


class AccountsConfig(AppConfig):
    """Employee account models use this label to track login and reset data.

    Workspace membership and device credentials are each managed by their own domains.
    """

    name = "srv.accounts"
    label = "veriq_accounts"
