"""The execution app registers plans, Runs, jobs, attempts, and leases.

Persistence mappings provide existing tables for scheduling, capacity, and execution receipts.
"""

from django.apps import AppConfig


class ExecutionConfig(AppConfig):
    """Execution models bind app identity through this label.

    Job phases, attempts, and leases are still advanced uniformly by execution domain transactions.
    """

    name = "srv.execution"
    label = "veriq_execution"
