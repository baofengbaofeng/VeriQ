"""Hatch 构建钩子区分开发 editable 与正式 wheel，只有正式产物强制包含经过完整库存校验的前端；源码归档携带合同和构建帮助
模块，使没有 Git 或仓库父级时仍可重建。

服务代码位于当前项目目录，安装时映射到 srv 包内。静态目录、契约和发行元数据通过明确的路径加入制品。
钩子只依赖标准库及 Hatchling，不导入尚未安装的应用。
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
    "release/version.json",
)


def _contract_targets(root: Path, source_archive: bool) -> dict[str, str]:
    """源码归档携带公开契约副本，安装包映射同一批结构定义供控制面读取。"""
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
    """许可证和配置样例优先从归档读取，在工作树构建时回溯到各自受管的源文件。"""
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
    """在后端选择具体产物类型后注入强制资源，editable 不检查前端，而正式 wheel 与 sdist 共享相同的静态校验；
    归档内优先读取随包携带的合同副本，避免依赖外部工作区。

    版本由 Hatch 已解析的项目元数据提供。缺失入口、库存或迁移属于构建失败，不生成空壳 wheel。不调用 Git，
    也不会在构建时生成伪造的提交标识。
    """

    def initialize(self, version: str, build_data: dict[str, Any]) -> None:
        """根据目标类型选择包内路径或源码相对路径，正式构建先检查静态字节再映射资源；开发安装只保留合同映射，因此干净
        checkout 能在尚未构建 React 时安装开发依赖。

        sdist 显式携带帮助模块和钩子，后续 wheel 无需原仓库。force_include 的键使用实际绝对源路径，避免受调用 cwd 影响。
        此钩子不负责测试门禁，构建发行入口另行执行完整验证。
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
            for name in ("hatch_build.py", "release_support.py"):
                mappings[str(root / name)] = name

    def _service_sources(
        self, root: Path, prefix: str, safe_path: Callable[[Path], None]
    ) -> dict[str, str]:
        """仅映射生产 Python 和显式业务数据，沿用 Hatch 的版本控制忽略规则并逐文件检查来源。"""
        targets = {}
        program = [root / "__init__.py"]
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
