"""Define model-submittable resource draft proposals, resource kinds, and size bounds.

Actual resource documents are still validated by domain contracts.
"""

from typing import Any

from srv.core.contracts import _schema

CONFIGURABLE_KINDS = tuple(_schema()["$defs"]["AgentConfigurableResourceKind"]["enum"])
MAX_RESOURCE_PROPOSAL_BYTES = 32768


def resource_model_schema() -> dict[str, Any]:
    """Describe only the cross-resource proposal structure on the model side.

    The exact DSL is validated by domain contracts, avoiding sending the full compiled schema to the
    provider on every planning call.
    """
    model = _schema()["$defs"]["AgentResourceDraftProposal"]
    resource = model["properties"]["resource"]
    document = {
        "type": "object",
        "properties": {
            "kind": {"enum": list(CONFIGURABLE_KINDS)},
            "document": {"type": "object"},
        },
        "required": ["kind", "document"],
        "additionalProperties": False,
    }
    return {
        **model,
        "properties": {
            **model["properties"],
            "resource": {**resource, "properties": {**resource["properties"], "content": document}},
        },
    }
