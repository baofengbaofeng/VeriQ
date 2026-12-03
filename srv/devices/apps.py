"""The devices app registers Runtime instances, enrollment requests, workspace bindings.

Authorization records for current device identity verification to read.
"""

from django.apps import AppConfig


class DevicesConfig(AppConfig):
    """The device model registration entry provides a stable app label, keeping credential generations, bindings.

    Grants under the device domain's unified management.
    """

    name = "srv.devices"
    label = "veriq_devices"
