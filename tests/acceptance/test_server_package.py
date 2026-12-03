"""发行验收在隔离的源码副本中调用真实 Hatchling 构建后端，明确区分无需前端的开发安装与必须携带完整管理台的正式 wheel，
避免仓库中的旧暂存资源掩盖缺失输入。

构建副本不携带 Git 元数据，覆盖源码归档安装的路径解析。现有合同资源仍从相同的工作区相对目录提供。测试只读取当前解释器中
已锁定的构建工具，不访问包索引。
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

ROOT = Path(__file__).resolve().parents[2]


def test_compose_probe_supplies_valid_role_specific_configs(tmp_path: Path, monkeypatch) -> None:
    """用生产配置解析器核对引导前两份 Compose 配置，确保独立迁移进程拥有同库维护身份和完整安装密钥。"""
    monkeypatch.syspath_prepend(str(ROOT / "scripts"))
    from scripts.probe_container import _fixture_environment
    from srv.config.settings import load_settings
    from srv.persistence.mysql_url import parse_mysql_url

    environment = _fixture_environment(tmp_path)
    service = load_settings(Path(environment["VERIQ_CONFIG_DIRECTORY"]) / "veriq.json")
    migration = load_settings(Path(environment["VERIQ_MIGRATION_CONFIG_DIRECTORY"]) / "veriq.json")
    service_url = parse_mysql_url(service.database_url.get_secret_value())
    migration_url = parse_mysql_url(migration.database_url.get_secret_value())
    assert (service_url.host, service_url.database) == (migration_url.host, migration_url.database)
    assert (service_url.username, migration_url.username) == ("veriq", "root")
    assert service.master_key == migration.master_key
    assert service.signing_key == migration.signing_key


@pytest.fixture(name="checkout")
def checkout_fixture(tmp_path: Path) -> Path:
    """复制服务源码和合同输入到没有 Git 信息的临时目录，刻意排除现有静态产物与虚拟环境，使每个构建断言只依赖该测试明确准
    备的文件而非开发机器缓存。

    源码使用普通复制，不修改与人工维护工作区共享的依赖 inode。构建依赖由执行 pytest 的已锁定 Python 环境提供。
    正式产物写入本次测试目录，避免污染正常发行输出。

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
    """正式 wheel 必须在缺少管理台时明确失败，而不能生成仅含 Python 的可安装空壳；此断言检查真实构建退出码及可操作诊断，
    并确认失败没有留下可误发的 wheel。

    当前解释器来自 srv 的冻结开发环境。不使用隔离环境下载来掩盖缺失的构建依赖。英文错误必须指出前端输入，
    便于流水线定位失败阶段。

    """
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "build",
            "--wheel",
            "--no-isolation",
            "srv",
            "--outdir",
            "wheels",
        ],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0, "Standard wheel incorrectly accepted missing frontend"
    assert "frontend" in (result.stdout + result.stderr).lower()
    assert not list((checkout / "wheels").glob("*.whl"))


def test_editable_install_does_not_require_frontend(checkout: Path) -> None:
    """干净源码的 editable 构建必须允许首次安装开发依赖，不要求先运行 Vite；这里直接调用真实 PEP660 后端，
    防止正式资源钩子意外破坏开发者启动顺序。

    editable 输出仅用于开发，不应伪装成可部署 wheel。与正式构建使用同一个项目配置，区别来自后端的版本参数。不引入 uv
    网络解析，从而将失败限定在本地构建契约。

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
    """使用最小但完整的前端库存构建正式服务端包，让启动探测和篡改检查共享相同的独立构建条件和包入口。"""
    source = checkout / "web/dist"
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
        [
            sys.executable,
            "-m",
            "build",
            "--wheel",
            "--no-isolation",
            "srv",
            "--outdir",
            "wheels",
        ],
        cwd=checkout,
        check=True,
    )
    return next((checkout / "wheels").glob("*.whl"))


def test_installed_wheel_serves_static_routes_without_external_services(
    server_wheel: Path, tmp_path: Path
) -> None:
    """把真实构建的 wheel 装入隔离解释器，借用冻结依赖且不接触索引，验证缺少外部服务时仍可完成生产静态探测。"""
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
    # 链接已锁定的第三方依赖目录。隔离环境优先从自己的安装目录读取服务端包，避免源码检出参与静态路由探测。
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
    """在没有原检出和 Git 的目录重建正式 wheel，验证源码归档保留正常业务文件且排除被忽略的本机数据。"""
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
            "migrations/mysql_initial_inventory.json",
            "migrations/mysql_initial_tables.sql",
            "migrations/mysql_initial_triggers.sql",
            "mcp_api/tools/workspaces.json",
        } <= members
        archive.extractall(extracted, filter="data")
    subprocess.run(
        [*build, "--wheel", str(next(extracted.iterdir())), "--outdir", str(archives)],
        check=True,
    )
    with zipfile.ZipFile(next(archives.glob("*.whl"))) as rebuilt:
        with zipfile.ZipFile(server_wheel) as original:
            assert set(rebuilt.namelist()) == set(original.namelist())


def test_wheel_verifier_checks_real_resources_and_rejects_tampering(
    server_wheel: Path,
) -> None:
    """真实 wheel 必须携带入口、图外资源、合同和迁移。独立验证器须拒绝缺少清单或保留旧库存的可解压篡改包。"""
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
