"""Pair editable HTTP datasets with deployment-registered fixed routes.

Credentials and transport receive only configuration after authorization completes.
"""

from collections.abc import Callable
from dataclasses import dataclass
import re
from typing import Any
from srv.resources.datasets.connection import DatasetConnection
from srv.core.contracts import validate_schema
from srv.core.problem import Problem


def unavailable() -> Problem:
    """Uniformly hide the difference between unregistered targets, unauthorized targets, and revoked credentials.

    Error bodies never contain internal addresses or credential references.
    """
    return Problem(
        422, "DATASET_CONNECTION_UNAVAILABLE", "Dataset connection or binding is unavailable"
    )


@dataclass(frozen=True)
class BoundDataset:
    """The authorization result carries the checked data definition and deployment connection.

    Callers need not infer address, identity, or key again from request fields.
    """

    document: dict[str, Any]
    connection: DatasetConnection


SecretResolver = Callable[[str, str], object]
DatasetBinding = tuple[BoundDataset, SecretResolver]


def scoped_connection(
    registry: dict[str, DatasetConnection],
    workspace_id: str,
    user_id: str,
    environment_version_id: str | None,
    ref: str,
    *,
    service_account: bool = False,
) -> DatasetConnection:
    """Locate by immutable connection version, then check workspace, user, and environment.

    Ordinary drafts and read paths never disclose other deployment information.
    """
    target = registry.get(ref)
    if (
        target is None
        or target.workspace_id != workspace_id
        or target.environment_version_id != environment_version_id
        or user_id not in (target.service_account_ids if service_account else target.user_ids)
    ):
        raise unavailable()
    return target


def bind_connection(
    registry: dict[str, DatasetConnection],
    workspace_id: str,
    user_id: str,
    environment_version_id: str | None,
    document: dict[str, Any],
    *,
    service_account: bool = False,
) -> BoundDataset:
    """Independently check the calling environment and user authorization.

    Then verify method, path, mapping, and authentication; every failure occurs before key
    resolution.
    """
    if validate_schema("DatasetV2", document) or document["source"]["kind"] != "HTTP":
        raise unavailable()
    source = document["source"]
    # The UUID in the declaration is only an index; the current user and runtime environment come
    # from the caller's independent authorization context and cannot be substituted with another
    # connection in the same workspace.
    target = scoped_connection(
        registry,
        workspace_id,
        user_id,
        environment_version_id,
        source["connectionRef"],
        service_account=service_account,
    )
    if (
        source["environmentVersionId"] != environment_version_id
        or source["method"] not in target.routes.get(source["path"], ())
        or (source["method"] == "GET" and source["body"] is not None)
    ):
        raise unavailable()
    # Header names compare case-insensitively; duplicate case spellings could make the signature and
    # server interpretation differ, so they are rejected before actual bytes are generated.
    headers = {h.lower() for h in source["headers"]}
    if (
        len(headers) != len(source["headers"])
        or not headers <= {h.lower() for h in target.request_headers}
        or target.signature_header.lower() in headers
        or any(any(not 32 <= ord(c) <= 126 for c in v) for v in source["headers"].values())
    ):
        raise unavailable()
    auth = source["auth"]
    if auth.get("algorithm", auth["kind"]) not in target.auth_kinds:
        raise unavailable()
    if auth["kind"] != "NONE":
        # The connection-approved operations and this single version's approved purpose must both
        # hold; authorization from other credentials on the same host cannot widen this key's use.
        grant = target.credentials.get(auth["secretRef"])
        if (
            not grant
            or grant.version_id != auth["secretVersionId"]
            or auth.get("algorithm", auth["kind"]) not in grant.purposes
        ):
            raise unavailable()
    if (
        auth["kind"] in {"API_KEY", "SIGNED"}
        and target.signature_header.lower() != auth["header"].lower()
    ):
        raise unavailable()
    if auth["kind"] == "SIGNED":
        # Use an explicit stack to limit total nodes and nesting depth before evaluating in a fixed
        # context; expressions have no general function calls or key-reading nodes.
        pending = [(auth["input"], 1)]
        count = 0
        while pending:
            node, depth = pending.pop()
            count += 1
            if (
                count > 64
                or depth > 8
                or (node["op"] == "PARAMETER" and node["name"] not in source["parameters"])
            ):
                raise unavailable()
            pending.extend((child, depth + 1) for child in node.get("parts", []))
            if "input" in node:
                pending.append((node["input"], depth + 1))
    # Every declared field has a unique mapping; a row field may still be absent because the field
    # declaration, not the mapping path, determines whether it is required.
    mapping = source["mapping"]
    if set(mapping["values"]) != set(document["fields"]) or (
        {"order", "parentKey"} & mapping.keys()
    ) != ({"order", "parentKey"} if document["shape"] == "TREE" else set()):
        raise unavailable()
    for template in source["headers"].values():
        for token in re.findall(r"\{\{(.*?)\}\}", template):
            if token != "request.timestamp" and (
                not token.startswith("arg.") or token[4:] not in source["parameters"]
            ):
                raise unavailable()
    body = source["body"] or {}
    if "parameter" in body and body["parameter"] not in source["parameters"]:
        raise unavailable()
    if (
        "raw" in body
        and isinstance(body["raw"], dict)
        and source["parameters"].get(body["raw"]["parameter"]) != "string"
    ):
        raise unavailable()
    for pair in body.get("form", []):
        if (
            isinstance(pair["value"], dict)
            and pair["value"]["parameter"] not in source["parameters"]
        ):
            raise unavailable()
    for pair in source["query"]:
        if (
            isinstance(pair["value"], dict)
            and pair["value"]["parameter"] not in source["parameters"]
            or pair["name"] == source.get("pagination", {}).get("parameter")
        ):
            raise unavailable()
    return BoundDataset(document, target)
