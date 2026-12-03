"""Check server dependency direction and locate broken paths, assembly back-references, and import cycles."""

import ast
from dataclasses import dataclass
import importlib.util
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
ASSEMBLY_MODULES = frozenset({"srv.veriq_server", "srv.workspaces.control_routers"})


@dataclass(frozen=True)
class Edge:
    """Record one import's source, target, and line, with a type flag marking real dependencies.

    The flag distinguishes directory constraints from dependencies loaded during module initialization.
    """

    source: str
    target: str
    line: int
    type_only: bool


class Imports(ast.NodeVisitor):
    """Collect absolute, relative, and function-local imports from the syntax tree alone.

    Checking needs neither Django application nor database driver initialization.
    """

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
        """Give import and conditional nodes dedicated context while traversing other nodes recursively.

        This covers delayed imports inside function and class bodies.
        """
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
        """Anchor relative imports at the current package and prefer resolvable submodules for actual targets.

        Package-directory forms therefore still check the real dependency target.
        """
        prefix = node.module or ""
        if node.level:
            prefix = importlib.util.resolve_name("." * node.level + prefix, self.package)
        for alias in node.names:
            child = f"{prefix}.{alias.name}"
            self._record(child if child in self.modules else prefix, node.lineno)

    def _visit_if(self, node: ast.If) -> None:
        """Track type-checking import context and restore the previous flag before alternate branches.

        This prevents modules loaded at runtime from being hidden.
        """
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
    """Build the source inventory from Git index and unstaged files, skipping tests and historical migrations.

    Production modules remain the basis for boundary decisions.
    """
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
    """Check target delivery before deciding whether a domain may depend on it.

    This prevents shared infrastructure from reverse-loading business entry points.
    """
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
    """Follow runtime import paths and report modules on cycles back to an active module.

    Pure type imports are checked separately by the caller.
    """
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
    """Check import direction and value dependency cycles for candidate source and output sorted locations.

    The locations support local and continuous-integration diagnosis.
    """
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
