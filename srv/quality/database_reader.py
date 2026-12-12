"""Admit database probes and bound the lifetime of each isolated driver process."""

from __future__ import annotations

import asyncio
from contextlib import suppress
import json
from pathlib import Path
import re
import sys
from threading import BoundedSemaphore
from typing import TYPE_CHECKING, Any

from srv.quality.configured_log_reader import valid_evidence_host
from srv.quality.database_worker import identifier
from srv.reports.services.report import protected_string_variants

if TYPE_CHECKING:
    from srv.config.settings import Settings

_SLOTS = BoundedSemaphore(4)
_WORKER = Path(__file__).with_name("database_worker.py")


class DatabaseEvidenceError(ValueError):
    """An external database could not provide evidence within the configured limits."""


def validate_database_destination(settings: Settings, config: dict[str, Any]) -> None:
    """Require one literal engine, host, port and database approved by the installation."""
    engine, host, port = config.get("engine"), config.get("host"), config.get("port")
    db = identifier(config.get("database"))
    if (
        engine not in {"MYSQL", "POSTGRESQL", "ORACLE", "MONGODB"}
        or not isinstance(host, str)
        or not valid_evidence_host(host)
    ):
        raise ValueError("Invalid database destination")
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise ValueError("Invalid database port")
    # The native MySQL client treats localhost as a Unix socket and ignores the port.
    if engine == "MYSQL" and (host.lower() == "localhost" or config.get("schema", db) != db):
        raise ValueError("Invalid MySQL TCP database destination")
    if "schema" in config:
        identifier(config["schema"])
        if engine == "MONGODB":
            raise ValueError("Invalid database schema")
    if "authDatabase" in config:
        identifier(config["authDatabase"])
    if "replicaSet" in config and not re.fullmatch("[A-Za-z0-9_-]{1,63}", config["replicaSet"]):
        raise ValueError("Invalid replica set")
    if engine != "MONGODB" and config.keys() & {"authDatabase", "replicaSet"}:
        raise ValueError("Invalid database authentication options")
    authority = f"[{host}]" if ":" in host else host
    if f"{engine}://{authority}:{port}/{db}" not in settings.quality_evidence_database_targets:
        raise ValueError("Unapproved database destination")


async def _call(
    settings: Settings, config: dict[str, Any], secret: str | None, query: dict[str, Any] | None
) -> dict[str, Any]:
    validate_database_destination(settings, config)
    if not secret or not secret.strip():
        raise ValueError("Missing database credential")
    # Waiting requests must not queue up behind remote I/O.
    if not _SLOTS.acquire(blocking=False):  # pylint: disable=consider-using-with
        raise DatabaseEvidenceError("Database evidence unavailable")
    try:
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            str(_WORKER),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={},
        )
        try:
            payload = {
                "config": {
                    key: config[key]
                    for key in (
                        "engine",
                        "host",
                        "port",
                        "database",
                        "username",
                        "schema",
                        "authDatabase",
                        "replicaSet",
                    )
                    if key in config
                },
                "ca": settings.quality_database_ca_bundle,
                "secret": secret,
                "redactions": protected_string_variants({secret}),
                "query": query,
            }
            async with asyncio.timeout(10):
                out, _ = await process.communicate(json.dumps(payload).encode())
            if process.returncode == 0:
                result: dict[str, Any] = json.loads(out)
                return result
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.communicate()
    except (OSError, TimeoutError, ValueError):
        pass
    finally:
        _SLOTS.release()
    raise DatabaseEvidenceError("Database evidence unavailable")


async def check_database_connection(
    settings: Settings, config: dict[str, Any], secret: str | None
) -> dict[str, Any]:
    """Authenticate and run a fixed probe without touching business tables."""
    return await _call(settings, config, secret, None)


# pylint: disable-next=too-many-arguments,too-many-positional-arguments
async def read_database_evidence(
    settings: Settings,
    config: dict[str, Any],
    secret: str | None,
    object_name: str,
    key_value: str,
    fields: list[str],
) -> dict[str, Any]:
    """Resolve the exact approved object, projection and fixed tenant before driver I/O."""
    obj = next((item for item in config["objects"] if item["name"] == object_name), None)
    if obj is None:
        raise ValueError("Unknown database evidence object")
    if not isinstance(key_value, str) or not key_value.strip() or len(key_value) > 512:
        raise ValueError("Invalid database evidence lookup")
    if (
        not isinstance(fields, list)
        or not 1 <= len(fields) <= 32
        or any(identifier(field) not in obj["fields"] for field in fields)
        or len(set(fields)) != len(fields)
    ):
        raise ValueError("Invalid database evidence projection")
    if ("tenantField" in obj) != ("tenantValue" in obj):
        raise ValueError("Incomplete database tenant scope")
    identifier(obj["name"])
    identifier(obj["key"])
    if "tenantField" in obj:
        identifier(obj["tenantField"])
        if not isinstance(obj["tenantValue"], str) or not obj["tenantValue"].strip():
            raise ValueError("Invalid database tenant scope")
    return await _call(settings, config, secret, {"obj": obj, "key": key_value, "fields": fields})
