"""The installation and operations app records site installation state and audit records.

Letting operations interfaces read the current instance identity and committed operation facts.
"""

from django.apps import AppConfig


class OperationsConfig(AppConfig):
    """Operations models locate the installation-state and audit tables via an independent app label.

    Site initialization and runtime audit share the same mapping.
    """

    name = "srv.operations"
    label = "veriq_operations"
