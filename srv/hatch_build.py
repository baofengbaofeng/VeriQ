"""The Hatch build hook distinguishes development editable from formal wheels.

Only formal artifacts force inclusion of a frontend validated by the full inventory, and source archives carry contracts
and build helper modules so they can be rebuilt without Git or a repository parent.

Service code lives in the current project directory and maps into the srv package at install time. The static directory,
contracts, and release metadata are added to artifacts through explicit paths. The hook depends only on the standard
library and Hatchling and does not import the not-yet-installed application.
"""

from collections.abc import Callable
import importlib.util
from pathlib import Path
from typing import Any

from hatchling.builders.config import BuilderConfig
from hatchling.builders.hooks.plugin.interface import BuildHookInterface

SERVICE_PACKAGES = (
    "accounts",
    "agent",
    "ai",
    "bundles",
    "config",
    "core",
    "credentials",
    "devices",
    "examples",
    "execution",
    "mcp_api",
    "migrations",
    "notifications",
    "operations",
    "persistence",
    "reports",
    "resources",
    "quality",
    "table_queries",
    "transport",
    "workspaces",
)
SERVICE_DATA = (
    "examples/data/manifest.json",
    "examples/data/assets/*.json",
    "execution/server_compile_entry.mjs",
    "mcp_api/tools/*.json",
    "migrations/mysql_initial_inventory.json",
    "migrations/mysql_initial_tables.sql",
    "migrations/mysql_initial_triggers.sql",
    "migrations/mysql_requirement_documents.sql",
    "migrations/mysql_requirement_parsing.sql",
    "migrations/mysql_user_preferences.sql",
    "migrations/mysql_requirement_case_links.sql",
    "migrations/mysql_manual_executions.sql",
    "migrations/mysql_manual_step_results.sql",
    "migrations/mysql_test_defects.sql",
    "migrations/mysql_workspace_evidence_sources.sql",
    "migrations/mysql_run_system_logs.sql",
    "migrations/mysql_workspace_evidence_connections.sql",
    "migrations/mysql_run_log_polls.sql",
    "migrations/mysql_defect_attachments.sql",
    "migrations/mysql_database_evidence.sql",
    "migrations/mysql_agent_attachments.sql",
    "migrations/mysql_requirement_attachments.sql",
    "migrations/mysql_defect_attachment_storage.sql",
    "release/version.json",
)


def _contract_targets(root: Path, source_archive: bool) -> dict[str, str]:
    """Source archives carry a copy of the public contract.

    The install package maps the same structural definitions for the control plane to read.
    """
    contracts = root / "_release/contracts"
    if not contracts.exists():
        contracts = root.parent / "packages/contracts"
    schema_target = "_release/contracts/schemas" if source_archive else "srv/_schemas"
    targets = {
        str(schema): f"{schema_target}/{schema.name}"
        for schema in sorted((contracts / "schemas").glob("*.schema.json"))
        if schema.is_file()
    }
    targets[str(contracts / "openapi/platform.yaml")] = (
        "_release/contracts/openapi/platform.yaml" if source_archive else "srv/_openapi.json"
    )
    return targets


def _release_metadata(root: Path, target: str) -> dict[str, str]:
    """Read the license and configuration sample from the archive when available.

    Falling back to their managed source files when building from the work tree.
    """
    targets = {}
    for name, relative in (
        ("LICENSE", "LICENSE"),
        ("NOTICE", "THIRD_PARTY_NOTICES.md"),
        ("server.example.json", "deploy/server.example.json"),
    ):
        source = root / "_release" / name
        if not source.exists():
            source = root.parent / relative
        if not source.is_file():
            raise ValueError("Missing server release legal or configuration resource")
        targets[str(source)] = f"{target}/{name}"
    return targets


class CustomBuildHook(BuildHookInterface[BuilderConfig]):
    """Inject forced resources after the backend selects the concrete artifact type.

    Editable does not check the frontend, while the formal wheel and sdist share the same static validation; inside the
    archive, the bundled contract copy is preferred to avoid depending on an external workspace.

    The version comes from the project metadata already resolved by Hatch. A missing entry, inventory, or migration is a
    build failure and does not generate an empty-shell wheel. It does not call Git and does not generate a fake commit
    identifier at build time.
    """

    def initialize(self, version: str, build_data: dict[str, Any]) -> None:
        """Choose package-internal or source-relative paths by target type.

        Formal builds check static bytes before mapping resources, while development installs keep only contract
        mappings so a clean checkout can install development dependencies before React is built.

        The sdist explicitly carries helper modules and the hook, so later wheels do not need the original repository.
        force_include keys use actual absolute source paths to avoid depending on the invocation cwd. This hook is not
        responsible for the test gate; the release entry performs full validation separately.
        """
        root = Path(self.root)
        source_archive = self.target_name == "sdist"
        prefix = "" if source_archive else "srv/"
        mappings = build_data.setdefault("force_include", {})
        mappings.update(_contract_targets(root, source_archive))
        if version == "editable":
            return
        spec = importlib.util.spec_from_file_location(
            "veriq_release_support", root / "release_support.py"
        )
        assert spec is not None and spec.loader is not None
        support = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(support)
        mappings.update(self._service_sources(root, prefix, support.safe_path))
        static = root / "static/dist"
        support.validate_static(static, self.metadata.version)
        engine = root / "release/engine-inventory.json"
        if not engine.is_file():
            raise ValueError("Missing candidate engine inventory")
        if not (root / "mcp_api/tools/workspaces.json").is_file():
            raise ValueError("Missing default MCP tool catalog")
        if not (root / "migrations/migrations/0001_initial.py").is_file():
            raise ValueError("Missing Django physical schema migration")
        mappings[str(static)] = prefix + "static/dist"
        mappings[str(engine)] = prefix + "release/engine-inventory.json"
        mappings.update(_release_metadata(root, "_release" if source_archive else "srv/release"))
        if source_archive:
            mappings[str(root / "hatch_build.py")] = "hatch_build.py"

    def _service_sources(
        self, root: Path, prefix: str, safe_path: Callable[[Path], None]
    ) -> dict[str, str]:
        """Map only production Python and explicit business data, following Hatch's version-control ignore rules.

        Checking each source file.
        """
        targets = {}
        program = [root / "__init__.py", root / "release_support.py"]
        for package in SERVICE_PACKAGES:
            program.extend((root / package).rglob("*.py"))
        for pattern in SERVICE_DATA:
            program.extend(root.glob(pattern))
        for file in sorted(program):
            relative = file.relative_to(root).as_posix()
            if file.is_file() and self.build_config.include_path(relative, explicit=True):
                safe_path(file)
                targets[str(file)] = prefix + relative
        return targets
