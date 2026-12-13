"""Map the current physical tables created by the Django installation migration."""

from __future__ import annotations

from typing import ClassVar, Self

from django.db import models


class PublishedRow(models.Model):
    """Use the real auto-increment physical primary key and explicit business identifiers.

    Forbid Django from creating or rewriting existing tables at deployment.
    """

    id: models.BigAutoField[int, int] = models.BigAutoField(primary_key=True)
    # The annotation reflects the manager Django auto-generates for concrete models, preserving each model's query
    # return type.
    objects: ClassVar[models.Manager[Self]]

    # Django reads this metadata when mapping the model to the existing table.
    class Meta:  # pylint: disable=too-few-public-methods
        """Declare the abstract base shared by all control-plane mappings.

        Keep the database-generated auto-increment primary key and leave the physical table structure to release
        migrations.
        """

        abstract = True
        managed = False


class AttributedRow(PublishedRow):
    """Provide attribution columns for models that expose both creator and updater.

    The concrete domain verifies the business subject and writes it as a plain identifier.
    """

    created_by: models.CharField[str, str] = models.CharField(max_length=64)
    updated_by: models.CharField[str, str] = models.CharField(max_length=64)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(PublishedRow.Meta):  # pylint: disable=too-few-public-methods
        """Let concrete business projections inherit the creator and updater columns.

        Preserving the unmanaged base configuration; the abstract mapping itself registers no additional table.
        """

        abstract = True


class WorkspaceMetricRow(PublishedRow):
    """Provide a workspace column for status counts, lease summaries, and similar queries.

    Callers can scope queries to authorized workspaces before aggregating.
    """

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)

    # Django reads this metadata when mapping the model to the existing table.
    class Meta(PublishedRow.Meta):  # pylint: disable=too-few-public-methods
        """Let current tables with a workspace dimension share the statistics filter field.

        Concrete models each declare their table name and inherit the unmanaged mapping.
        """

        abstract = True
