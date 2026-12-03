"""The operator-approved engine inventory reader validates ApprovedEngineInventoryV1.

It requires a unique complete release per engineVersion with package/lock/dependencies/compiler.tgz.
Generated source paths must not be marked as approved releases.
"""

import json
from collections.abc import Mapping
from hashlib import sha256
from pathlib import Path
from typing import Any

from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.config.settings import Settings

_CONNECTED_COMPONENTS = (
    ("compilerConnectedDatasets", "2.0"),
    ("runnerSdkConnectedDatasets", "2.0"),
)
_HTTP_COMPONENTS = (("compilerHttpDatasets", "1.0"), ("runnerSdkHttpDatasets", "1.0"))


class ApprovedEngines:
    """Load the approved inventory; require returns the engine description and canonical hash.

    ApprovedEngines paths must obey Workspace scope.
    """

    def __init__(self, settings: Settings, raw: bytes | None = None):
        """Record the path or preloaded raw bytes for test injection without disk reads.

        The ApprovedEngines.__init__ path must obey Workspace scope.
        """
        self.path = settings.approved_engine_inventory_path
        self.raw = raw

    def require(self, version: str) -> tuple[dict[str, Any], str]:
        """Match the unique engine version and check the file allowlist.

        Errors normalize to ENGINE_NOT_APPROVED; the ApprovedEngines.require path must obey Workspace
        scope.
        """
        try:
            if not self.path:
                raise ValueError("Absent inventory")
            raw = self.raw if self.raw is not None else Path(self.path).read_bytes()
            if len(raw) > 2 * 1024 * 1024:
                raise ValueError("Oversize inventory")
            document = json.loads(raw)
            if validate_schema("ApprovedEngineInventoryV1", document):
                raise ValueError("Invalid inventory")
            matches = [e for e in document["engines"] if e["engineVersion"] == version]
            if len(matches) != 1:
                raise ValueError("Engine not approved")
            engine = matches[0]
            paths = [f["path"] for f in engine["files"]]
            if len(paths) != len(set(paths)) or not {
                "package.json",
                "package-lock.json",
                "dependencies.json",
                "engine/compiler.tgz",
            } <= set(paths):
                raise ValueError("Incomplete release inventory")
            if any(
                not (
                    p
                    in {
                        "package.json",
                        "package-lock.json",
                        "dependencies.json",
                        "engine/compiler.tgz",
                    }
                    or p.startswith("vendor/")
                )
                for p in paths
            ):
                raise ValueError("Generated source cannot be release-approved")
            return engine, sha256(canonical_bytes(engine)).hexdigest()
        except (OSError, ValueError, KeyError, TypeError):
            raise Problem(
                409, "ENGINE_NOT_APPROVED", "Operator-approved engine inventory is unavailable"
            ) from None

    def require_validation(
        self,
        version: str,
        required_capabilities: Mapping[str, object],
        *,
        inventory_hash: str | None = None,
    ) -> dict[str, Any]:
        """Check whether the managed compilation's approved release covers the frozen task's connected requirements.

        On completion, first verify the submitted inventory hash before deciding component
        capabilities. Static data requires both compiler and SDK to support the connected format; HTTP
        additionally requires both components' live-read protocol. Tasks without data may still use
        an old release lacking these optional declarations.
        """
        engine, approved_hash = self.require(version)
        if inventory_hash is not None and inventory_hash != approved_hash:
            raise Problem(409, "ENGINE_INVENTORY_MISMATCH", "Compiler release inventory differs")
        if not supports_validation(engine, required_capabilities):
            raise Problem(
                409, "ENGINE_NOT_APPROVED", "Approved engine lacks required dataset capabilities"
            )
        return engine


def supports_validation(
    engine: Mapping[str, object], required_capabilities: Mapping[str, object]
) -> bool:
    """Check compiler and SDK declarations in the approved inventory against the task's frozen data protocol.

    A job is accepted only when both components have the required capabilities.
    """
    components: tuple[tuple[str, str], ...] = ()
    if required_capabilities.get("httpDatasets"):
        components = _CONNECTED_COMPONENTS + _HTTP_COMPONENTS
    elif required_capabilities.get("connectedDatasets"):
        components = _CONNECTED_COMPONENTS
    return all(engine.get(field) == protocol for field, protocol in components)
