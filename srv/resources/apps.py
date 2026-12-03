"""The resources app registers publishable assets, versions, drafts, dependencies, and validation receipts.

Datasets follow the resource revision and publishing domain boundaries.
"""

from django.apps import AppConfig


class ResourcesConfig(AppConfig):
    """The resource domain registers version and validation fact mappings uniformly.

    Datasets and other assets query resource tables through the same Django app label.
    """

    name = "srv.resources"
    label = "veriq_resources"
