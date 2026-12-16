"""Release acceptance invokes the real Hatchling build backend in an isolated source copy.

It clearly distinguishes a frontend-free development install from an official wheel that must carry the complete admin
console, preventing old staging resources in the repository from masking missing inputs.

The build copy carries no Git metadata, covering path resolution for source-archive installs. Existing contract
resources are still provided from the same workspace-relative directories. Tests read only the build tools
already pinned in the current interpreter and do not access package indexes.
"""

from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import os
import json
import tarfile
import zipfile

import pytest

from scripts.wheelhouse import wheel_build_args
from srv.config.settings import load_settings
from srv.persistence.mysql_url import parse_mysql_url

ROOT = Path(__file__).resolve().parents[2]


def test_compose_probe_supplies_valid_role_specific_configs(tmp_path: Path, monkeypatch) -> None:
    """Use the production configuration parser to check both pre-bootstrap Compose configurations.

    This ensures the independent migration process has same-database maintenance identity and complete
    installation keys.
    """
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    # The compose probe uses sibling scripts after the fixture installs their test import path.
    # pylint: disable-next=import-outside-toplevel
    from scripts.probe_container import _fixture_environment

    environment = _fixture_environment(tmp_path)
    service = load_settings(Path(environment["VERIQ_CONFIG_DIRECTORY"]) / "veriq.json")
    migration = load_settings(Path(environment["VERIQ_MIGRATION_CONFIG_DIRECTORY"]) / "veriq.json")
    service_url = parse_mysql_url(service.database_url.get_secret_value())
    migration_url = parse_mysql_url(migration.database_url.get_secret_value())
    assert (service_url.host, service_url.database) == (migration_url.host, migration_url.database)
    assert (service_url.username, migration_url.username) == ("veriq", "root")
    assert service.readiness_trigger_routine and not migration.readiness_trigger_routine
    assert service.master_key == migration.master_key
    assert service.signing_key == migration.signing_key


@pytest.fixture(name="checkout")
def checkout_fixture(tmp_path: Path) -> Path:
    """Copy service source and contract inputs into a temporary directory without Git metadata.

    Existing static artifacts and virtual environments are deliberately excluded, so each build assertion depends
    only on files this test explicitly prepares rather than developer-machine caches.

    Source uses plain copying, not modifying dependency inodes shared with the manually maintained workspace. Build
    dependencies come from the pinned Python environment running pytest. Official artifacts are written into this test's
    directory to avoid polluting normal release output.

    """
    target = tmp_path / "checkout"
    shutil.copytree(
        ROOT / "srv",
        target / "srv",
        ignore=shutil.ignore_patterns(".*", "static", "tests", "__pycache__", "build", "src"),
    )
    shutil.copytree(ROOT / "packages/contracts/schemas", target / "packages/contracts/schemas")
    shutil.copytree(ROOT / "packages/contracts/openapi", target / "packages/contracts/openapi")
    shutil.copy2(ROOT / "LICENSE", target / "LICENSE")
    shutil.copy2(ROOT / "THIRD_PARTY_NOTICES.md", target / "THIRD_PARTY_NOTICES.md")
    (target / "deploy").mkdir()
    shutil.copy2(ROOT / "deploy/server.example.json", target / "deploy/server.example.json")
    metadata = target / "srv/release"
    metadata.mkdir(exist_ok=True)
    (metadata / "engine-inventory.json").write_text('{"schemaVersion":"1.0","engines":[]}')
    (target / "srv/.gitignore").write_text("local-only.py\n")
    (target / "srv/core/local-only.py").write_text('marker = "IGNORED_CHECKOUT_ONLY"\n')
    (target / "srv/core/local.log").write_text("LOCAL_CHECKOUT_LOG\n")
    return target


def test_standard_wheel_refuses_missing_frontend(checkout: Path) -> None:
    """The official wheel must fail explicitly when the admin console is missing.

    It must not produce an installable Python-only shell; this assertion checks the real build exit code and actionable
    diagnostics, and confirms failure leaves no wheel that could be published by mistake.

    The current interpreter comes from srv's frozen development environment. An isolated environment download is
    not used to hide missing build dependencies. The English error must identify the frontend input so pipelines
    can locate the failing stage.

    """
    result = subprocess.run(
        [sys.executable, *wheel_build_args("wheels")],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0, "Standard wheel incorrectly accepted missing frontend"
    assert "frontend" in (result.stdout + result.stderr).lower()
    assert not list((checkout / "wheels").glob("*.whl"))


def test_editable_install_does_not_require_frontend(checkout: Path) -> None:
    """An editable build of clean source must allow first-time installation of development dependencies.

    It must not require running Vite first; the real PEP660 backend is called directly, preventing an official resource
    hook from accidentally breaking the developer startup order.

    Editable output is for development only and must not masquerade as a deployable wheel. It uses the same project
    configuration as the official build, with the difference coming from the backend's version parameter. uv network
    resolution is not introduced, confining failures to the local build contract.

    """
    environment = checkout / "editable"
    subprocess.run(["uv", "venv", "--python", sys.executable, str(environment)], check=True)
    result = subprocess.run(
        [
            "uv",
            "pip",
            "install",
            "--python",
            str(environment / "bin/python"),
            "--no-deps",
            "--editable",
            "srv",
        ],
        cwd=checkout,
        capture_output=True,
        text=True,
        env={**os.environ, "UV_CACHE_DIR": "/tmp/veriq-uv", "UV_LINK_MODE": "copy"},
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.fixture(name="server_wheel")
def server_wheel_fixture(checkout: Path) -> Path:
    """Build the official server package with a minimal but complete frontend inventory.

    Startup probing and tamper checks share the same independent build conditions and package entry.
    """
    source = checkout / "apps/web/dist"
    (source / ".vite").mkdir(parents=True)
    (checkout / "package.json").write_text('{"version":"0.1.0"}')
    (source / "index.html").write_text("<h1>VeriQ</h1>")
    (source / "app.js").write_text("export const ready = true;")
    (source / "worker.js").write_text("self.close();")
    (source / ".vite/manifest.json").write_text(
        json.dumps({"index.html": {"file": "app.js", "isEntry": True}})
    )
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts/stage_web.py"),
            "--root",
            str(checkout),
            "--commit",
            "a" * 40,
            "--build-id",
            "acceptance",
        ],
        check=True,
    )
    subprocess.run(
        [sys.executable, *wheel_build_args("wheels")],
        cwd=checkout,
        check=True,
    )
    return next((checkout / "wheels").glob("*.whl"))


def test_installed_wheel_serves_static_routes_without_external_services(
    server_wheel: Path, tmp_path: Path
) -> None:
    """Install the really built wheel into an isolated interpreter.

    Borrow frozen dependencies without touching indexes; verify production static probing still completes when
    external services are missing.
    """
    environment = tmp_path / "installed"
    subprocess.run(["uv", "venv", "--python", sys.executable, str(environment)], check=True)
    python = environment / "bin/python"
    subprocess.run(
        [
            "uv",
            "pip",
            "install",
            "--link-mode",
            "copy",
            "--no-index",
            "--no-deps",
            "--python",
            str(python),
            str(server_wheel),
        ],
        check=True,
    )
    # Link the already-pinned third-party dependency directory. The isolated environment prefers its own installation
    # directory when reading the server package, preventing the source checkout from participating in static-route
    # probing.
    site_packages = next(environment.glob("lib/python*/site-packages"))
    (site_packages / "frozen-dependencies.pth").write_text(
        sysconfig.get_path("purelib") + "\n", encoding="utf-8"
    )
    result = subprocess.run(
        [str(python), "-I", "-B", str(ROOT / "scripts/probe_install.py")],
        cwd=tmp_path,
        env={"PATH": "", "PYTHONDONTWRITEBYTECODE": "1"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    evidence = json.loads(result.stdout)
    assert evidence["productionStartsWithoutNodeOrChrome"] is True
    assert evidence["readOnlyPackage"] is True
    assert evidence["externalDependenciesReady"] is False


def test_sdist_rebuild_keeps_production_source_boundary(server_wheel: Path, tmp_path: Path) -> None:
    """Rebuild the official wheel in a directory without the original checkout or Git.

    Verify the source archive keeps normal business files and excludes ignored local data.
    """
    source = server_wheel.parent.parent / "srv"
    archives = tmp_path / "archives"
    build = [sys.executable, "-m", "build", "--no-isolation"]
    subprocess.run([*build, "--sdist", str(source), "--outdir", str(archives)], check=True)
    extracted = tmp_path / "extracted"
    with tarfile.open(next(archives.glob("*.tar.gz"))) as archive:
        members = {name.partition("/")[2] for name in archive.getnames()}
        assert {"core/local-only.py", "core/local.log"}.isdisjoint(members)
        assert {
            "ai/providers.py",
            "migrations/apps.py",
            "migrations/migrations/0001_initial.py",
            "migrations/migrations/0007_run_log_polls.py",
            "migrations/mysql_run_log_polls.sql",
            "migrations/migrations/0008_defect_attachments.py",
            "migrations/mysql_defect_attachments.sql",
            "migrations/mysql_database_evidence.sql",
            "migrations/mysql_initial_inventory.json",
            "migrations/mysql_initial_tables.sql",
            "migrations/mysql_initial_triggers.sql",
            "mcp_api/tools/workspaces.json",
        } <= members
        archive.extractall(extracted, filter="data")
    subprocess.run(
        [sys.executable, *wheel_build_args(archives, next(extracted.iterdir()))],
        check=True,
    )
    with zipfile.ZipFile(next(archives.glob("*.whl"))) as rebuilt:
        with zipfile.ZipFile(server_wheel) as original:
            assert set(rebuilt.namelist()) == set(original.namelist())


def test_wheel_verifier_checks_real_resources_and_rejects_tampering(
    server_wheel: Path,
) -> None:
    """A real wheel must carry the entry, graph-external resources, contracts, and migrations.

    The independent verifier must reject an extractable tampered package that lacks a manifest or keeps stale inventory.
    """
    wheel = server_wheel
    with zipfile.ZipFile(wheel) as archive:
        assert "srv/core/local-only.py" not in archive.namelist()
        assert "srv/core/local.log" not in archive.namelist()
        assert "srv/static/dist/index.html" in archive.namelist()
        assert "srv/static/dist/worker.js" in archive.namelist()
        assert "srv/migrations/migrations/0001_initial.py" in archive.namelist()
        assert "srv/_openapi.json" in archive.namelist()
        assert len(archive.namelist()) == len(set(archive.namelist()))
        records = {name: archive.read(name) for name in archive.namelist()}
    command = [sys.executable, str(ROOT / "scripts/verify_wheel.py"), str(wheel)]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr
    manifest = "srv/mcp_api/tools/workspaces.json"
    assert manifest in records
    record_path = next(name for name in records if name.endswith(".dist-info/RECORD"))
    stripped = {name: content for name, content in records.items() if name != manifest}
    stripped[record_path] = b"".join(
        line
        for line in records[record_path].splitlines(keepends=True)
        if not line.startswith(manifest.encode() + b",")
    )
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, content in stripped.items():
            archive.writestr(name, content)
    rejected = subprocess.run(command, capture_output=True, text=True, check=False)
    assert rejected.returncode != 0
    assert "Required server package resources are missing" in rejected.stderr
    records["srv/static/dist/worker.js"] = b"changed"
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, content in records.items():
            archive.writestr(name, content)
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    assert result.returncode != 0
    assert "mismatch" in result.stderr.lower()


def test_bootstrap_uses_separate_migration_identity_and_verified_schema():
    """Both deployment paths must bootstrap without executing DDL as the service identity."""
    deploy = ROOT / "deploy"
    unit = (deploy / "veriq-migrate.service").read_text()
    assert "User=veriq-migrate\n" in unit
    assert "--config /etc/veriq-migrate/veriq.json migrate" in unit
    assert "--config /etc/veriq/veriq.json serve" in (deploy / "veriq.service").read_text()
    assert "init --require-migrated" in (deploy / "bootstrap.sh").read_text()
    assert 'command: ["init", "--require-migrated"]' in (deploy / "compose.yaml").read_text()
