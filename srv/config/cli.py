"""操作员 CLI：初始化配置与安装密钥、迁移、诊断、创建管理员或启动 Django ASGI 控制服务。

`init` 以 0600 独占写配置与 installation-secret，并登记密钥摘要；重复 init 保留已有主密钥环字节。issuer
子命令仅输出公钥元数据；create-admin 消费安装密钥后删除密钥文件。
异常路径统一短错误，避免 ValidationError/Problem 字符串化泄露口令或密钥材料。
"""

import argparse
import asyncio
import ctypes
import getpass
import json
import os
import secrets
import signal
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

from pydantic import ValidationError
from django.db import DatabaseError

from srv.config.installation import initialize, provision_setup_secret
from srv.config.settings import (
    Settings,
    load_settings,
    operator_config_values,
    resolve_settings_values,
)
from srv.core.log import configure_logging, log
from srv.core.logging_context import new_trace, use_trace
from srv.core.problem import Problem
from srv.operations.audit_context import audit_actor, use_audit_actor
from srv.operations.operation_audit import cli_operation_event
from srv.operations.services.operation_audit import (
    defer_operation_audit,
    record_operation_audit,
    replaying_operation_audits,
)
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.migrate import migrate


def secure_write(path: Path, content: str, *, replace: bool = False) -> None:
    """将完整配置或安装密钥同步到同目录的私有文件，再原子发布文件名，避免其他进程读取到截断内容。

    首次创建使用硬链接独占目标名，并发初始化只能有一个写入者成功。更新配置时使用原子替换，
    临时文件同步成功后才切换名称。POSIX 上还需同步父目录；这一步失败时，新的完整文件可能已经可见。
    """
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(temporary, path)
        else:
            os.link(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    if os.name == "posix":
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


async def run(args: argparse.Namespace) -> None:
    """在独立操作员作用域运行命令并记录结果，维护审计使用本次系统主体和新事件编号绑定失败或成功结果。"""
    settings: Settings | None = None

    def remember_settings(config: Settings) -> None:
        nonlocal settings
        settings = config

    command = args.command
    event_id = str(uuid4())
    status = 499
    with use_audit_actor("SYSTEM:CLI_" + args.command.upper().replace("-", "_")):
        try:
            await _run(args, remember_settings)
            status = 200
        except Problem as problem:
            status = problem.status
            raise
        except (ValidationError, ValueError):
            status = 400
            raise
        except Exception:
            status = 500
            raise
        finally:
            event = cli_operation_event(event_id, command, status)
            offline_key_command = command == "rotate-master-key" or (
                command == "rekey" and status == 400
            )
            defer_audit = offline_key_command or (
                status != 200 and command in {"init", "migrate", "restore"}
            )
            if settings is None or not defer_audit:
                log(
                    "_undef",
                    "audit.cli_outcome",
                    event_id=event_id,
                    operation=command,
                    status=status,
                )
            # 离线密钥操作和要求保持目标原状的失败只写本机审计队列，服务恢复后按原事件身份补传。
            if settings is not None and defer_audit:
                await defer_operation_audit(settings, event)
            elif settings is not None:
                try:
                    db = Database(settings)
                    try:
                        await record_operation_audit(db, event)
                    finally:
                        await db.close()
                except (DatabaseError, OSError) as error:
                    log("_undef", "audit.cli_write_failed", error_type=type(error).__name__)


async def _run(args: argparse.Namespace, remember_settings: Callable[[Settings], None]) -> None:
    """按子命令执行 issuer、init、migrate、doctor、create-admin 或 serve，并统一管理数据库生命周期。"""
    overrides = {
        field: getattr(args, field, None) for field in ("public_url", "host", "port", "environment")
    }
    if args.command == "issuer":
        from srv.bundles.issuer import Issuer

        if args.operation == "init":
            issuer = Issuer.initialize(args.path)
        else:
            issuer = Issuer(args.path)
            if args.operation == "rotate":
                issuer.rotate()
            elif args.operation == "revoke":
                if not args.key_id:
                    raise ValueError("Key ID required")
                issuer.revoke(args.key_id)
            issuer = Issuer(args.path)
        print(json.dumps(issuer.public()))
        return
    if args.command == "init":
        existed = args.config.exists()
        stored = json.loads(args.config.read_text()) if existed else {}
        values = resolve_settings_values(args.config, overrides)
        if "database_url" not in values:
            values["database_url"] = getpass.getpass("MySQL URL: ")
        for field in ("master_key", "signing_key"):
            if field not in values:
                values[field] = secrets.token_hex(32)
        if "bundle_issuer_path" not in values and not existed:
            from srv.bundles.issuer import Issuer

            issuer_path = args.config.parent / "veriq-issuer" / "issuer.json"
            if not issuer_path.exists():
                Issuer.initialize(issuer_path)
            values["bundle_issuer_path"] = str(issuer_path.resolve())
        settings = Settings.model_validate(values)
        remember_settings(settings)
        persisted = operator_config_values(settings.model_dump())
        if not existed:
            secure_write(args.config, json.dumps(persisted, indent=2) + "\n")
        else:
            # 环境变量可覆盖本次运行配置，但回写仍保留磁盘已有的密钥字节，避免启动时的环境覆盖意外轮换持久化密钥。
            persisted.update(
                {key: stored[key] for key in ("master_key", "signing_key") if key in stored}
            )
            if "master_key" in stored:
                # 已有主密钥字节与密钥 ID、历史密钥环一并保留，避免回写将旧标识绑定到不同字节而使既有加密数据无法解密。
                persisted["master_key_id"] = stored.get("master_key_id", "primary")
                persisted["previous_master_keys"] = stored.get("previous_master_keys", {})
            if persisted != stored:
                secure_write(args.config, json.dumps(persisted, indent=2) + "\n", replace=True)
        await migrate(settings)

        def secret_from_file() -> str:
            """仅在安装未完成时创建权限受限的密钥文件，重复运行引导复用原始文件以便完成同一次初始化。"""
            secret_path = Path(args.config).with_suffix(".installation-secret")
            if not secret_path.exists():
                secure_write(secret_path, secrets.token_urlsafe(32) + "\n")
            secret = secret_path.read_text(encoding="utf8").strip()
            if not secret or len(secret) > 256:
                raise ValueError("Installation secret file is invalid")
            return secret

        await provision_setup_secret(settings, secret_from_file)
        print(
            (
                "VeriQ initialized. Configuration and installation-secret files are operator-only. Use setup or "
                "create-admin; back up external keys."
            )
        )
        return
    settings = load_settings(args.config, overrides)
    remember_settings(settings)
    if args.command == "migrate":
        await migrate(settings)
        print("VeriQ database migration complete.")
        return
    if args.command == "rotate-master-key":
        from srv.credentials.rekey import rotate_configuration

        rotate_configuration(settings, args.output, args.new_key_id)
        print(
            "VeriQ key rotation configuration created. Keep previous keys and switch configuration before rekeying."
        )
        return
    if args.command == "rekey":
        from srv.credentials.rekey import validate_rekey_request

        validate_rekey_request(services_stopped=args.services_stopped, limit=args.limit)
    db = Database(settings)
    try:
        if args.command == "serve-mcp":
            from uvicorn import Config, Server

            from srv.mcp_api.http import create_mcp_app

            if settings.mcp is None:
                raise ValueError("MCP is not configured")
            mcp_server = Server(
                Config(
                    create_mcp_app(settings, db),
                    host=settings.mcp.host,
                    port=settings.mcp.port,
                    access_log=False,
                    log_config=None,
                )
            )
            async with replaying_operation_audits(db):
                await mcp_server.serve()
            if not mcp_server.started:
                raise ValueError("MCP failed to start")
            return
        if args.command == "bind-file-volume" or (
            args.command == "serve" and settings.artifact_backend == "FILE"
        ):
            from srv.core.file_volume import check_volume

            alias = orm_alias(settings)
            from srv.reports.artifact_orm import bind_native_volume

            root = Path(settings.artifact_directory)

            def bind() -> None:
                """验证或登记本机实际挂载卷，在安装事务提交前核对卷标识，避免把错误挂载发布给其他服务节点。"""
                identifier = bind_native_volume(
                    alias, root, audit_actor(), adopt=args.command == "bind-file-volume"
                )
                check_volume(root, identifier)

            await run_orm_transaction(alias, bind, lock_installation=True)
            if args.command == "bind-file-volume":
                print("Verified the registered FILE artifact volume.")
                return
        if args.command == "backup":
            from srv.persistence.recovery import backup

            receipt = await backup(
                db,
                settings,
                args.destination,
                services_stopped=args.services_stopped,
                configuration_path=args.config,
            )
            print(json.dumps({"manifestSha256": receipt}))
        elif args.command == "restore":
            from srv.persistence.recovery import restore

            await restore(
                db,
                settings,
                args.source,
                expected_digest=args.expected_manifest_sha256,
                services_stopped=args.services_stopped,
                allow_restore=args.allow_restore,
                confirm_empty_target=args.confirm_empty_target,
                allow_s3_inventory=args.allow_s3_inventory,
                configuration_path=args.config,
            )
            print("VeriQ backup restored. Run doctor and readiness checks before enabling writers.")
        elif args.command == "rekey":
            from srv.credentials.rekey import rekey

            print(
                json.dumps(
                    await rekey(
                        db, settings, services_stopped=args.services_stopped, limit=args.limit
                    )
                )
            )
        elif args.command == "doctor":
            from srv.config.published_site import load_published_site
            from srv.operations.readiness import ReadinessMonitor

            monitor = ReadinessMonitor(settings, db, load_published_site(settings))
            try:
                checks = await monitor.check()
                if not all(checks.values()):
                    raise ValueError("Critical dependencies are unavailable")
            finally:
                await monitor.close()
            print("VeriQ database, schema, static package and configured storage checks are ready.")
        elif args.command == "create-admin":
            secret_path = args.config.with_suffix(".installation-secret")
            password = getpass.getpass("Administrator password (12+ characters): ")
            if password != getpass.getpass("Confirm password: "):
                raise ValueError("Passwords do not match")
            from srv.core.validation import validate_api

            data = {
                "installationSecret": secret_path.read_text().strip(),
                "email": args.email,
                "displayName": args.display_name,
                "password": password,
            }
            validate_api("SetupRequest", data)
            await initialize(settings, data)
            secret_path.unlink(missing_ok=True)
            print("VeriQ administrator created; installation secret consumed.")
        elif args.command == "compile-worker":
            from srv.execution.services.server_compilation import serve_compiler

            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, stop.set)
            await serve_compiler(db, settings, stop, once=args.once)
        elif args.command == "agent-worker":
            from srv.agent.services.agent_tasks import advance_tasks, serve_agent_tasks

            if args.once:
                await advance_tasks(db, settings)
            else:
                await serve_agent_tasks(db, settings)
        else:
            from srv.execution.services.server_compilation import embedded_compilers

            async with embedded_compilers(db, settings), replaying_operation_audits(db):
                await _serve_web(db, settings)
    finally:
        await db.close()


async def _serve_web(db: Database, settings: Settings) -> None:
    """运行控制面监听器，结束时先回收请求和后台组件，再由调用者关闭本地 Worker 和数据库。"""
    from srv.agent.services.agent_tasks import serve_agent_tasks
    from srv.config.asgi import control_server, make_asgi_app

    application = make_asgi_app(settings, db)
    server = control_server(application, settings.host, settings.port)
    agent_worker = asyncio.create_task(serve_agent_tasks(db, settings))
    transport = asyncio.create_task(server.serve())
    stop = asyncio.Event()
    shutdown = asyncio.create_task(stop.wait())
    try:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        completed, _ = await asyncio.wait(
            (shutdown, agent_worker, transport), return_when=asyncio.FIRST_COMPLETED
        )
        if agent_worker in completed:
            agent_worker.result()
        if transport in completed:
            transport.result()
            if not server.started:
                raise RuntimeError("Django control listener did not start")
    finally:
        server.should_exit = True
        agent_worker.cancel()
        shutdown.cancel()
        await asyncio.gather(agent_worker, shutdown, return_exceptions=True)
        try:
            await asyncio.gather(transport, return_exceptions=True)
        finally:
            await application.close()


def _run_command(args: argparse.Namespace) -> None:
    configure_logging()
    with use_trace(new_trace()):
        asyncio.run(run(args))


def main() -> None:
    """解析 veriq_server 子命令并运行异步入口；敏感校验失败时只打印固定短错误信息不回显输入。"""
    parser = argparse.ArgumentParser(prog="veriq", description="VeriQ control service")
    parser.add_argument("--config", type=Path, default=Path("veriq.json"))
    parser.add_argument("--public-url")
    parser.add_argument("--host")
    parser.add_argument("--port", type=int)
    parser.add_argument("--environment", choices=["production", "development"])
    sub = parser.add_subparsers(dest="command", required=True)
    issuer = sub.add_parser(
        "issuer",
        help="Initialize/rotate/revoke the dedicated bundle issuer; output public metadata only",
    )
    issuer.add_argument("operation", choices=["init", "show", "rotate", "revoke"])
    issuer.add_argument("--path", type=Path, required=True)
    issuer.add_argument("--key-id")
    sub.add_parser("init")
    sub.add_parser("migrate")
    sub.add_parser("serve")
    sub.add_parser("serve-mcp", help="Serve the employee MCP endpoint")
    sub.add_parser("doctor")
    sub.add_parser(
        "bind-file-volume", help="Verify historical FILE evidence and bind its original volume"
    )
    worker = sub.add_parser("compile-worker", help="Process trusted server-side validation jobs")
    worker.add_argument("--once", action="store_true", help="Process at most one validation job")
    agent_worker = sub.add_parser(
        "agent-worker", help="Process durable Test Agent background tasks"
    )
    agent_worker.add_argument("--once", action="store_true", help="Process one batch of due tasks")
    backup_parser = sub.add_parser(
        "backup",
        help="Consistent offline database/artifact/key snapshot; requires MySQL global read lock privilege",
    )
    backup_parser.add_argument("--destination", type=Path, required=True)
    backup_parser.add_argument("--services-stopped", action="store_true")
    restore_parser = sub.add_parser(
        "restore", help="Restore into an empty migrated target of the exact installed version"
    )
    restore_parser.add_argument("--source", type=Path, required=True)
    restore_parser.add_argument("--expected-manifest-sha256", required=True)
    restore_parser.add_argument("--services-stopped", action="store_true")
    restore_parser.add_argument("--allow-restore", action="store_true")
    restore_parser.add_argument("--confirm-empty-target", action="store_true")
    restore_parser.add_argument("--allow-s3-inventory", action="store_true")
    rotation = sub.add_parser(
        "rotate-master-key",
        help="Create a new private configuration retaining all previous master keys",
    )
    rotation.add_argument("--new-key-id", required=True)
    rotation.add_argument("--output", type=Path, required=True)
    rekey_parser = sub.add_parser(
        "rekey", help="Rewrap a bounded batch without changing credential version identities"
    )
    rekey_parser.add_argument("--services-stopped", action="store_true")
    rekey_parser.add_argument("--limit", type=int, default=100)
    admin = sub.add_parser("create-admin")
    admin.add_argument("--email", required=True)
    admin.add_argument("--display-name", required=True)
    try:
        if sys.platform.startswith("linux"):
            if ctypes.CDLL(None, use_errno=True).prctl(15, b"veriq", 0, 0, 0) != 0:
                raise OSError("VeriQ process identity could not be set")
        _run_command(parser.parse_args())
    except (ValidationError, ValueError, Problem, OSError):
        # 校验异常可能携带密钥等原始输入，终端仅返回固定失败提示，禁止把异常转换成字符串后回显给操作者。
        parser.exit(
            1, "VeriQ command failed. Check configuration, file permissions and command inputs.\n"
        )
    except Exception:
        parser.exit(1, "VeriQ command failed. Check database availability and migration status.\n")


if __name__ == "__main__":
    main()
