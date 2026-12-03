"""独立 wheel 验证器核对 ZIP 唯一成员、RECORD 摘要、迁移与完整静态库存，并可在仓库外进行离线安装和生产 HTTP 探测；
它不接受 editable 包作为已验证发行。

归档成员先检查路径及文件类型，再写入临时目录。干净安装只从显式 wheelhouse 取依赖，不能回退网络索引。生产探测进程的 PATH
为空，数据根位于只读包目录之外。
"""

import argparse
import base64
import csv
from email.parser import BytesParser
from hashlib import sha256
import io
import json
from typing import Any, TextIO, cast
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import tempfile
import zipfile
from release_processes import RunProcess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# 独立命令可从任意目录按路径执行，需要先定位与 Hatch 钩子共用的发布校验模块，再导入固定入口。
from srv.release_support import validate_static  # pylint: disable=wrong-import-position


def _verify_record(archive: zipfile.ZipFile, names: set[str]) -> str:
    """检查唯一的 RECORD、每个成员的真实字节及完整闭包，返回经过验证的包元数据目录供版本检查继续使用。"""
    records = [name for name in names if name.endswith(".dist-info/RECORD")]
    if len(records) != 1:
        raise ValueError("Wheel RECORD missing or ambiguous")
    record = records[0]
    seen = set()
    for name, digest, size in csv.reader(io.StringIO(archive.read(record).decode())):
        if name in seen or name not in names:
            raise ValueError("Wheel RECORD member mismatch")
        seen.add(name)
        if name == record and not digest and not size:
            continue
        content = archive.read(name)
        expected = "sha256=" + base64.urlsafe_b64encode(sha256(content).digest()).decode().rstrip(
            "="
        )
        if digest != expected or size != str(len(content)):
            raise ValueError("Wheel RECORD content mismatch")
    if seen != names:
        raise ValueError("Wheel RECORD closure mismatch")
    return record.removesuffix("RECORD")


def verify_wheel(wheel: Path) -> dict[str, Any]:
    """检查真实 wheel 的所有成员与 RECORD 精确对应，再用同一静态校验器验证解压资源；返回可绑定 release.json 的构建身份，
    发现重复、额外或篡改字节即失败。

    RECORD 自身不带散列是 wheel 标准规定的唯一例外。ZIP 中的路径不能携带绝对地址或父目录段。迁移、OpenAPI 和 Schema
    都是控制服务运行所需资源。文件权限只允许普通文件，归档链接不能成为安装路径跳转。
    """
    with (
        zipfile.ZipFile(wheel) as archive,
        tempfile.TemporaryDirectory(prefix="veriq-wheel-") as temporary,
    ):
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("Duplicate wheel member")
        for entry in archive.infolist():
            path = PurePosixPath(entry.filename)
            mode = entry.external_attr >> 16
            if (
                path.is_absolute()
                or any(part in {"", ".", ".."} for part in entry.filename.split("/"))
                or "\\" in entry.filename
            ):
                raise ValueError("Unsafe wheel member")
            if stat.S_IFMT(mode) not in {0, stat.S_IFREG}:
                raise ValueError("Unsafe wheel member type")
        metadata_directory = _verify_record(archive, set(names))
        required = {
            "srv/static/dist/index.html",
            "srv/_openapi.json",
            "srv/__init__.py",
            "veriq_server.py",
            "srv/migrations/apps.py",
            "srv/migrations/migrations/0001_initial.py",
            "srv/migrations/mysql_initial_inventory.json",
            "srv/migrations/mysql_initial_tables.sql",
            "srv/migrations/mysql_initial_triggers.sql",
            "srv/resources/datasets/dataset_copy_drf.py",
            "srv/table_queries/models.py",
            "srv/ai/providers.py",
            "srv/persistence/optional_values.py",
            "srv/bundles/apps.py",
            "srv/bundles/models.py",
            "srv/mcp_api/apps.py",
            "srv/mcp_api/models.py",
            "srv/mcp_api/tools/workspaces.json",
            "srv/mcp_api/tools/approvals.json",
            "srv/mcp_api/tools/assets.json",
            "srv/mcp_api/tools/execution.json",
            "srv/mcp_api/tools/executions.json",
            "srv/mcp_api/tools/reports.json",
            "srv/mcp_api/tools/resources.json",
            "srv/release/engine-inventory.json",
            "srv/release/LICENSE",
            "srv/release/NOTICE",
            "srv/release/server.example.json",
            "srv/release/version.json",
        }
        if not required <= set(names) or not any(
            name.startswith("srv/_schemas/") for name in names
        ):
            raise ValueError("Required server package resources are missing")
        metadata = metadata_directory + "METADATA"
        version = BytesParser().parsebytes(archive.read(metadata))["Version"]
        # 进程先取得刚创建的私有临时目录的实际路径，消除宿主目录别名的影响，再对归档中的文件及父级逐一执行链接检查。
        extraction_root = Path(temporary).resolve(strict=True)
        archive.extractall(extraction_root)
        info = validate_static(extraction_root / "srv/static/dist", version)
        return {
            "wheel": wheel.name,
            "sha256": sha256(wheel.read_bytes()).hexdigest(),
            "buildInfo": info,
        }


def _installed_probe(
    python: Path, root: Path, log: TextIO, evidence: Path, run_process: RunProcess
) -> dict[str, Any]:
    """使用安装解释器从隔离工作目录运行探测，并在成功或失败时保留生产服务诊断，方便区分启动和请求阶段的失败。"""
    probe = Path(__file__).with_name("probe_install.py").read_text(encoding="utf-8")
    try:
        result = run_process(
            [str(python), "-I", "-B", "-c", probe],
            cwd=root,
            env={"PATH": "", "PYTHONDONTWRITEBYTECODE": "1"},
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError as error:
        log.write((error.stdout or "") + (error.stderr or ""))
        raise
    finally:
        server_log = root / "server.log"
        if server_log.exists():
            (evidence / "installed-server.log").write_bytes(server_log.read_bytes())
    log.write(result.stderr)
    return cast(dict[str, Any], json.loads(result.stdout))


def clean_install(
    wheel: Path,
    wheelhouse: Path,
    evidence: Path,
    run_process: RunProcess = subprocess.run,
) -> dict[str, Any]:
    """在仓库外创建空虚拟环境并仅通过离线 wheelhouse 安装候选，随后以只读包和空 PATH 启动真实生产服务；安装依赖、HTTP
    行为及进程退出任何一步失败都不能形成成功证明。

    临时环境验证后删除，避免占用发行构建机的有限空间。安装日志写入调用方指定证据目录，而非输出机密配置。
    探测使用合成的 S3 配置和回环占位端点，只核对安装后的静态运行与依赖缺失时的健康状态。数据库迁移独立验收。
    """
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="veriq-clean-install-") as directory:
        root = Path(directory)
        environment = root / "venv"
        python = environment / "bin/python"
        commands = [
            ["uv", "venv", "--python", sys.executable, str(environment)],
            [
                "uv",
                "pip",
                "install",
                "--python",
                str(python),
                "--no-index",
                "--only-binary",
                ":all:",
                "--link-mode",
                "copy",
                "--find-links",
                str(wheelhouse.resolve()),
                str(wheel.resolve()),
            ],
            [
                str(python),
                "-I",
                "-B",
                "-c",
                "import MySQLdb; print(MySQLdb.get_client_info())",
            ],
        ]
        with (evidence / "clean-install.log").open("w", encoding="utf-8") as log:
            for command in commands:
                run_process(command, cwd=root, check=True, stdout=log, stderr=subprocess.STDOUT)
            report = _installed_probe(python, root, log, evidence, run_process)
        run_process(
            [
                sys.executable,
                "-m",
                "cyclonedx_py",
                "environment",
                str(python),
                "--output-reproducible",
                "--gather-license-texts",
                "--validate",
                "-o",
                str((evidence / "server-sbom.json").resolve()),
            ],
            check=True,
            cwd=root,
        )
        (evidence / "clean-install.json").write_text(
            json.dumps(report, indent=2) + "\n", encoding="utf-8"
        )
        return report


def main() -> None:
    """命令行默认只验证 wheel 字节，显式指定 wheelhouse 后再做真实离线安装；两种模式的报告字段不同，
    因此调用方不能把静态检查误写成已经完成无 Node 生产启动验收。

    错误保留英文操作诊断，并以非零退出码阻断发布。evidence 只记录构建输入和结果，不携带业务数据。
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("wheel", type=Path)
    parser.add_argument("--wheelhouse", type=Path)
    parser.add_argument("--evidence", type=Path, default=Path("work/package-evidence"))
    args = parser.parse_args()
    try:
        report = verify_wheel(args.wheel)
        if args.wheelhouse:
            report["cleanInstall"] = clean_install(args.wheel, args.wheelhouse, args.evidence)
        print(json.dumps(report))
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.CalledProcessError,
        zipfile.BadZipFile,
    ) as error:
        message = (
            "Installed wheel subprocess failed; inspect evidence logs"
            if isinstance(error, subprocess.CalledProcessError)
            else str(error)
        )
        parser.exit(1, f"Wheel verification failed: {message}\n")


if __name__ == "__main__":
    main()
