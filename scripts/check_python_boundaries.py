"""根据 Git 源码清单检查服务端依赖方向，把路径失效、装配反向引用和初始化导入循环定位到候选改动。"""

import ast
from dataclasses import dataclass
import importlib.util
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
ASSEMBLY_MODULES = frozenset({"srv.veriq_server", "srv.workspaces.control_routers"})


@dataclass(frozen=True)
class Edge:
    """记录一次导入的源模块、目标和行号，类型标记用于区分目录约束与模块初始化时的真实依赖。"""

    source: str
    target: str
    line: int
    type_only: bool


class Imports(ast.NodeVisitor):
    """只根据语法树收集绝对、相对及函数内导入，执行检查时无需初始化 Django 应用或数据库驱动。"""

    def __init__(self, module: str, package: str, modules: set[str]) -> None:
        self.module = module
        self.package = package
        self.modules = modules
        self.edges: list[Edge] = []
        self.type_only = False

    def _record(self, name: str, line: int) -> None:
        if name.startswith("srv.") and name != self.module:
            self.edges.append(Edge(self.module, name, line, self.type_only))

    def visit(self, node: ast.AST) -> None:
        """导入和条件节点须携带专用上下文，其余节点沿用标准库递归遍历，覆盖函数体及类体内的延迟导入。"""
        match node:
            case ast.Import():
                self._visit_import(node)
            case ast.ImportFrom():
                self._visit_import_from(node)
            case ast.If():
                self._visit_if(node)
            case _:
                self.generic_visit(node)

    def _visit_import(self, node: ast.Import) -> None:
        for alias in node.names:
            self._record(alias.name, node.lineno)

    def _visit_import_from(self, node: ast.ImportFrom) -> None:
        """相对导入以当前包为锚点，并优先记录可解析的子模块，使通过包目录的写法仍能检查实际依赖目标。"""
        prefix = node.module or ""
        if node.level:
            prefix = importlib.util.resolve_name("." * node.level + prefix, self.package)
        for alias in node.names:
            child = f"{prefix}.{alias.name}"
            self._record(child if child in self.modules else prefix, node.lineno)

    def _visit_if(self, node: ast.If) -> None:
        """跟踪类型检查分支的导入上下文，在进入备用分支前恢复原标记，以免隐藏实际运行时加载的模块。"""
        previous = self.type_only
        test = node.test
        self.type_only = previous or (
            (isinstance(test, ast.Name) and test.id == "TYPE_CHECKING")
            or (isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING")
        )
        self.visit(node.test)
        for statement in node.body:
            self.visit(statement)
        self.type_only = previous
        for statement in node.orelse:
            self.visit(statement)


def scanned_files() -> dict[str, Path]:
    """从 Git 索引及可提交的未暂存文件建立源码目录，跳过测试和历史迁移，以生产模块作为边界判断依据。"""
    output = subprocess.check_output(
        [
            "git",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            "srv",
        ],
        cwd=ROOT,
    )
    result = {}
    for path in map(Path, filter(None, output.decode().split("\0"))):
        if (
            path.suffix != ".py"
            or path.parts[1] in {"tests", "migrations"}
            or not (ROOT / path).is_file()
        ):
            continue
        module = path.parent if path.name == "__init__.py" else path.with_suffix("")
        result[".".join(module.parts)] = path
    return result


def violation(edge: Edge, modules: set[str]) -> str | None:
    """先核对目标模块是否随源码交付，再判断领域能否依赖该模块，防止公共基础设施逆向加载业务入口。"""
    source, target = edge.source.split("."), edge.target.split(".")
    if edge.target not in modules and not any(
        module.startswith(edge.target + ".") for module in modules
    ):
        if target[1] != "migrations":
            return "import does not resolve to a Git-visible module"
    if source[1] == "core" and target[1] != "core":
        return "shared primitives import an application or its persistence"
    if source[1] in {"config", "examples"} or edge.source in ASSEMBLY_MODULES:
        return None
    if edge.target in ASSEMBLY_MODULES or (
        target[1] == "config"
        and target[-1] in {"asgi", "routes", "cli", "django_settings", "native_views"}
    ):
        return "production implementation imports project assembly"
    targets_handler = target[-1].endswith("_drf")
    source_is_handler = source[-1].endswith("_drf")
    if targets_handler and not (source[1] == target[1] and source_is_handler):
        return "production implementation imports a DRF handler"
    return None


def value_import_cycles(graph: dict[str, set[str]]) -> list[str]:
    """沿运行时导入关系跟踪递归路径，回到活动模块时报告环所经模块，纯类型导入已由调用方单独检查。"""
    visited: set[str] = set()
    stack: dict[str, int] = {}
    path: list[str] = []
    cycles: list[str] = []

    def walk(module: str) -> None:
        if module in visited:
            return
        visited.add(module)
        stack[module] = len(path)
        path.append(module)
        for child in sorted(graph.get(module, ())):
            if child in stack:
                cycles.append("value import cycle: " + " → ".join([*path[stack[child] :], child]))
            else:
                walk(child)
        path.pop()
        del stack[module]

    for module in sorted(graph):
        walk(module)
    return cycles


def main() -> int:
    """对候选源码同时检查导入方向和值依赖循环，输出按路径排序的定位信息供本地与持续集成诊断。"""
    files = scanned_files()
    modules = set(files)
    findings = set()
    graph: dict[str, set[str]] = {}
    for module, path in sorted(files.items()):
        package = module if path.name == "__init__.py" else module.rsplit(".", 1)[0]
        imports = Imports(module, package, modules)
        imports.visit(ast.parse((ROOT / path).read_text(encoding="utf8"), filename=str(path)))
        for edge in imports.edges:
            if not edge.type_only and edge.target in modules:
                graph.setdefault(edge.source, set()).add(edge.target)
            reason = violation(edge, modules)
            if reason:
                kind = "type" if edge.type_only else "value"
                findings.add(f"{path}:{edge.line} {edge.target} — {reason} [{kind}]")
    findings.update(value_import_cycles(graph))
    if findings:
        print("\n".join(sorted(findings)))
        return 1
    print(f"Python dependency boundaries passed for {len(files)} source files.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
