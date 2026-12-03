"""The control plane separately uses serializers to validate request fields and project authorized results; creation.

Modification, and their audits are completed by each entry's current business transaction.
"""

from abc import ABC, abstractmethod
from typing import Any, Never, override

from rest_framework import serializers


class RequestSerializer[Instance](serializers.Serializer[Instance]):
    """Parse and validate the request parameters of a registered operation from the field definitions.

    The parse result is only handed to the caller to continue applying workspace permission and transaction rules.
    """

    @override
    def create(self, validated_data: Any) -> Never:
        """Reject direct creation of business records even after request fields validate.

        Ensuring create actions still go through the domain entry's authorization and audit transaction.
        """
        del validated_data
        raise TypeError("Request serializers cannot create records directly")

    @override
    def update(self, instance: Instance, validated_data: Any) -> Never:
        """Reject directly applying validated fields to an existing object.

        The caller must re-check workspace permission, resource state, and revision through the domain entry.
        """
        del instance, validated_data
        raise TypeError("Request serializers cannot update records directly")


class RepresentationSerializer[Instance](serializers.BaseSerializer[Instance], ABC):
    """Build public responses from data objects already authorized in the current workspace, keeping response fields.

    The request documents used to change records independent.
    """

    @override
    @abstractmethod
    def to_representation(self, instance: Instance) -> Any:
        """Extract the response fields registered for this operation from the verified business object.

        The concrete implementation decides the outward information and original data precision.
        """

    @override
    def to_internal_value(self, data: Any) -> Never:
        """Public responses may contain server-computed identity and status fields.

        Reject parsing such projections directly, and writes should use the registered request body.
        """
        del data
        raise TypeError("Representation serializers cannot validate request input")

    @override
    def create(self, validated_data: Any) -> Never:
        """Responses are generated from an already existing data object; if a caller tries to create a record this way.

        It gets an error before touching any persistence.
        """
        del validated_data
        raise TypeError("Representation serializers cannot create records")

    @override
    def update(self, instance: Instance, validated_data: Any) -> Never:
        """A read-only projection cannot update an existing business record.

        The writer must call the domain entry that holds the original workspace permission and current database
        transaction.
        """
        del instance, validated_data
        raise TypeError("Representation serializers cannot update records")
