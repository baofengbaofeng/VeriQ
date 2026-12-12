"""Check workspace and field relationships in a schema-validated database evidence policy."""

import re
from typing import Any

from srv.core.problem import Problem
from srv.resources.models import ResourceRow

_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,62}")


def validate_database_policy(alias: str, workspace: str, config: dict[str, Any]) -> None:
    """Bind the source to an active environment and enforce unambiguous field and rule policies."""
    objects = {entry["name"]: entry for entry in config["objects"]}
    rules = config["rules"]
    invalid = (
        len(objects) != len(config["objects"])
        or len({rule["name"] for rule in rules}) != len(rules)
        or (config["engine"] == "MONGODB" and "schema" in config)
        or (config["engine"] != "MONGODB" and bool({"authDatabase", "replicaSet"} & config.keys()))
    )
    for entry in objects.values():
        names = [entry["name"], entry["key"], *entry["fields"]]
        if "tenantField" in entry:
            names.append(entry["tenantField"])
        invalid |= any(not _IDENTIFIER.fullmatch(name) for name in names)
        invalid |= len({name.casefold() for name in entry["fields"]}) != len(entry["fields"])
        invalid |= ("tenantField" in entry) != ("tenantValue" in entry)
        invalid |= not set(entry.get("maskedFields", ())).issubset(entry["fields"])
    for rule in rules:
        target = objects.get(rule["object"], {})
        invalid |= rule["field"] not in target.get("fields", ())
        invalid |= rule["field"] in target.get("maskedFields", ())
    if invalid:
        raise Problem(400, "DATABASE_EVIDENCE_POLICY_INVALID", "Invalid database evidence policy")
    if not (
        ResourceRow.objects.using(alias)
        .filter(workspace_id=workspace, business_id=config["environmentId"], kind="ENVIRONMENT")
        .exclude(status="ARCHIVED")
        .exists()
    ):
        raise Problem(404, "ENVIRONMENT_NOT_FOUND", "Workspace environment not found")
