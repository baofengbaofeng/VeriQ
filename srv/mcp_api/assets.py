"""Register fixed business bindings for asset drafts, validation, and publishing.

Deployment manifests select tools and their public fields from these bindings.
"""

from dataclasses import replace

from srv.core.contracts import _schema
from srv.mcp_api.asset_operations import (
    AssetChanges,
    AssetValidation,
    asset_change_access,
    asset_publication_access,
    authorize_asset_change,
    authorize_asset_publication,
    validation_progress,
)
from srv.mcp_api.operations import (
    OrmQueueOperation,
    OrmApprovalOperation,
    OrmApprovalPolicy,
    RegisteredOperation,
)
from srv.config.settings import Settings
from srv.mcp_api.approvals import APPROVAL_PREVIEW_SCHEMA
from srv.mcp_api.queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    WORKSPACE,
    object_schema,
    orm_query_operation,
)

_KINDS = _schema()["$defs"]["ResourceKind"]
_NAME = {"type": "string", "minLength": 1, "maxLength": 160, "pattern": r"\S"}
_STATUS = {"enum": ["DRAFT", "PUBLISHED", "ARCHIVED"]}
_CONTENT = object_schema({"kind": _KINDS, "document": {"type": "object"}}, ("kind", "document"))
_CREATE = {
    "action": {"const": "CREATE"},
    "kind": _KINDS,
    "key": KEY,
    "name": _NAME,
    "content": _CONTENT,
}
_DRAFT = {
    "action": {"const": "UPDATE_DRAFT"},
    "resourceId": IDENTIFIER,
    "revision": INTEGER,
    "content": _CONTENT,
}
_METADATA = {
    "action": {"const": "UPDATE_METADATA"},
    "resourceId": IDENTIFIER,
    "expectedName": _NAME,
    "expectedStatus": _STATUS,
    "name": _NAME,
    "archived": {"type": "boolean"},
}
_CHANGES = [
    object_schema(_CREATE, tuple(_CREATE)),
    object_schema(_DRAFT, tuple(_DRAFT)),
    {
        **object_schema(_METADATA, ("action", "resourceId", "expectedName", "expectedStatus")),
        "anyOf": [{"required": ["name"]}, {"required": ["archived"]}],
    },
]


def asset_operations(settings: Settings) -> list[RegisteredOperation]:
    """Register resource draft and metadata writes, validation dispatch, and version publishing.

    Current employee authorization, approval policy, and receipt fields bind by business action.
    """
    service = AssetChanges(settings)
    policy = OrmApprovalPolicy(
        authorize=authorize_asset_change,
        execute=service.execute,
        preview=service.preview,
        is_current=service.is_current,
        access=asset_change_access,
        receipt_schema=object_schema(
            {
                "resourceId": IDENTIFIER,
                "revision": INTEGER,
                "status": _STATUS,
                "documentHash": _schema()["$defs"]["Sha256"],
            },
            ("resourceId",),
        ),
    )
    changes = [
        OrmApprovalOperation(
            operation_id=operation_id,
            input_schema=object_schema({**WORKSPACE, "change": change}, ("workspaceId", "change")),
            output_schema=APPROVAL_PREVIEW_SCHEMA,
            allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
            mcp_eligible=True,
            approval=policy,
        )
        for operation_id, change in (
            ("createResource", {"oneOf": _CHANGES}),
            ("updateDraft", _CHANGES[1]),
            ("updateResource", _CHANGES[2]),
        )
    ]
    return [*changes, *_validation_operations(settings)]


def _validation_operations(settings: Settings) -> list[RegisteredOperation]:
    service = AssetValidation(settings)
    string = {"type": "string"}
    document = {"resourceId": IDENTIFIER, "revision": INTEGER}
    source = {"sourceHash": _schema()["$defs"]["Sha256"], "engineVersion": string}
    validation_fields = {**document, **source, "jobId": IDENTIFIER, "state": string}
    validate = OrmQueueOperation(
        operation_id="validateResource",
        input_schema=object_schema({**WORKSPACE, **document}, ("workspaceId", *document)),
        output_schema=object_schema(validation_fields),
        allowed_output_fields=frozenset(validation_fields),
        enqueue=service.enqueue,
        mcp_eligible=True,
    )
    lookup = orm_query_operation(
        "getJob",
        validation_progress,
        inputs={"jobId": IDENTIFIER},
        required=("jobId",),
        outputs={
            "jobId": IDENTIFIER,
            "kind": {"const": "VALIDATE"},
            "state": string,
            "outcome": _schema()["$defs"]["Outcome"],
            "waitReason": string,
            "errorCode": string,
            "diagnostics": {
                "type": "array",
                "maxItems": 20,
                "items": object_schema(
                    {"code": string, "path": string, "pathStatus": {"enum": ["EXACT", "REDACTED"]}},
                    ("code", "path", "pathStatus"),
                ),
            },
            "receipt": object_schema({"id": IDENTIFIER, **document, **source}),
        },
    )
    return [
        validate,
        lookup,
        replace(lookup, operation_id="getValidationReceipt"),
        OrmApprovalOperation(
            operation_id="publishResource",
            input_schema=object_schema(
                {**WORKSPACE, **document, "validationJobId": IDENTIFIER},
                ("workspaceId", *document, "validationJobId"),
            ),
            output_schema=APPROVAL_PREVIEW_SCHEMA,
            allowed_output_fields=frozenset(APPROVAL_PREVIEW_SCHEMA["properties"]),
            mcp_eligible=True,
            approval=OrmApprovalPolicy(
                authorize=authorize_asset_publication,
                execute=service.publish,
                preview=service.preview,
                is_current=service.is_current,
                access=asset_publication_access,
                receipt_schema=object_schema(
                    {
                        "resourceId": IDENTIFIER,
                        "versionId": IDENTIFIER,
                        "versionNo": INTEGER,
                        "sha256": _schema()["$defs"]["Sha256"],
                    },
                    ("resourceId", "versionId", "versionNo", "sha256"),
                ),
            ),
        ),
    ]
