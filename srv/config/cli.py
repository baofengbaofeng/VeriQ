"""Operator CLI: initialize configuration and the setup secret, migrate, diagnose, create an administrator.

Or start the Django ASGI control service.

`init` exclusively writes the configuration and installation-secret with mode 0600 and registers the key digest; a
repeated init preserves the existing master-key ring bytes. The issuer subcommand outputs only public key metadata;
create-admin consumes the setup secret and then deletes the secret file. Exception paths uniformly use short errors to
avoid stringified ValidationError/Problem leaking passwords or key material.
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
from uvicorn import Config, Server

from srv.bundles.issuer import Issuer
from srv.core.file_volume import check_volume, sync_directory
from srv.config.published_site import load_published_site
from srv.operations.readiness import ReadinessMonitor
from srv.core.validation import validate_api

from srv.agent.services import agent_tasks
from srv.config import asgi
from srv.config.installation import initialize, provision_setup_secret
from srv.execution.services import server_compilation
from srv.persistence import recovery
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
    replay_operation_audit_batch,
    replaying_operation_audits,
)
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.migrate import migrate
from srv.credentials import rekey as key_operations


def secure_write(path: Path, content: str, *, replace: bool = False) -> None:
    """Sync the complete configuration or setup secret to a private file in the same directory.

    Then atomically publish the filename so other processes cannot read truncated content.

    Initial creation uses a hard link to exclusively claim the target name, so only one writer can succeed during
    concurrent initialization. Updating configuration uses atomic replacement and switches the name only after the
    temporary file is synced. On POSIX the parent directory must also be synced; if this step fails, the new complete
    file may already be visible.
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
        sync_directory(path.parent)


async def _audit_outcome(
    settings: Settings | None,
    event_id: str,
    command: str,
    status: int,
) -> None:
    """Persist the command result in the database or the role-specific offline audit queue."""
    event = cli_operation_event(event_id, command, status)
    offline_key_command = command == "rotate-master-key" or (command == "rekey" and status == 400)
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
    # Offline key operations and failures that require keeping the target unchanged write only to the local
    # audit queue, and are replayed with the original event identity after the service recovers.
    if settings is not None and defer_audit:
        await defer_operation_audit(settings, event)
    elif settings is not None:
        try:
            db = Database(settings)
            try:
                await record_operation_audit(db, event)
                if command == "migrate" and status == 200:
                    while await replay_operation_audit_batch(db):
                        pass
            finally:
                await db.close()
        except (DatabaseError, OSError) as error:
            log("_undef", "audit.cli_write_failed", error_type=type(error).__name__)


async def run(args: argparse.Namespace) -> None:
    """Run the command in an independent operator scope and record the result.

    Maintenance audits bind the failure or success result with the current system subject and a new event ID.
    """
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
            await _audit_outcome(settings, event_id, command, status)


def _manage_issuer(args: argparse.Namespace) -> None:
    """Manage the local signing issuer and expose only its public metadata."""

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


async def _initialize_command(
    args: argparse.Namespace,
    overrides: dict[str, str | int | None],
    remember_settings: Callable[[Settings], None],
) -> None:
    """Prepare the trusted operator configuration before issuing or reusing the one-time setup secret."""
    existed = args.config.exists()
    stored = json.loads(args.config.read_text()) if existed else {}
    values = resolve_settings_values(args.config, overrides)
    if "database_url" not in values:
        values["database_url"] = getpass.getpass("MySQL URL: ")
    for field in ("master_key", "signing_key"):
        if field not in values:
            values[field] = secrets.token_hex(32)
    if "bundle_issuer_path" not in values and not existed:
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
        # Environment variables may override this run's configuration, but writing back still keeps the key bytes
        # already on disk, so a startup environment override does not unexpectedly rotate the persisted keys.
        persisted.update(
            {key: stored[key] for key in ("master_key", "signing_key") if key in stored}
        )
        if "master_key" in stored:
            # Keep the existing master-key bytes together with the key ID and previous key ring, so writing back
            # does not bind the old identifier to different bytes and make existing encrypted data undecryptable.
            persisted["master_key_id"] = stored.get("master_key_id", "primary")
            persisted["previous_master_keys"] = stored.get("previous_master_keys", {})
        if persisted != stored:
            secure_write(args.config, json.dumps(persisted, indent=2) + "\n", replace=True)
    require_migrated = getattr(args, "require_migrated", False)
    if not require_migrated:
        await migrate(settings)

    def secret_from_file() -> str:
        """Create the restricted-permission secret file only while installation is incomplete.

        A repeated bootstrap reuses the original file so the same initialization can complete.
        """
        secret_path = Path(args.config).with_suffix(".installation-secret")
        if not secret_path.exists():
            secure_write(secret_path, secrets.token_urlsafe(32) + "\n")
        secret = secret_path.read_text(encoding="utf8").strip()
        if not secret or len(secret) > 256:
            raise ValueError("Installation secret file is invalid")
        return secret

    if not await provision_setup_secret(
        settings, secret_from_file, require_migrated=require_migrated
    ):
        print("VeriQ already initialized.")
        return
    print(
        (
            "VeriQ initialized. Configuration and installation-secret files are operator-only. Use setup or "
            "create-admin; back up external keys."
        )
    )


async def _serve_mcp(settings: Settings, db: Database) -> None:
    """Start the employee MCP listener with the current installation audit replay service."""

    # Load the separate MCP transport SDK only for the MCP listener command.
    # pylint: disable-next=import-outside-toplevel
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


async def _bind_volume(settings: Settings, *, adopt: bool) -> None:
    """Verify or register the mounted artifact volume in the installation transaction."""

    alias = orm_alias(settings)
    # Bind unmanaged artifact models after orm_alias has initialized the registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.artifact_orm import bind_native_volume

    root = Path(settings.artifact_directory)

    def bind() -> None:
        """Verify or register the actually mounted local volume.

        Check the volume identifier before the installation transaction commits, preventing a wrong mount from
        being published to other service nodes.
        """
        identifier = bind_native_volume(alias, root, audit_actor(), adopt=adopt)
        check_volume(root, identifier)

    await run_orm_transaction(alias, bind, lock_installation=True)


async def _create_admin(args: argparse.Namespace, settings: Settings) -> None:
    """Consume the one-time setup secret only after validating the submitted administrator data."""
    secret_path = args.config.with_suffix(".installation-secret")
    password = getpass.getpass("Administrator password (12+ characters): ")
    if password != getpass.getpass("Confirm password: "):
        raise ValueError("Passwords do not match")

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


async def _storage_command(args: argparse.Namespace, settings: Settings, db: Database) -> None:
    """Execute a requested offline backup, restore or key rotation against the selected database."""
    if args.command == "backup":
        receipt = await recovery.backup(
            db,
            settings,
            args.destination,
            services_stopped=args.services_stopped,
            configuration_path=args.config,
        )
        print(json.dumps({"manifestSha256": receipt}))
    elif args.command == "restore":
        await recovery.restore(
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
        print(
            json.dumps(
                await key_operations.rekey(
                    db, settings, services_stopped=args.services_stopped, limit=args.limit
                )
            )
        )


async def _doctor(settings: Settings, db: Database) -> None:
    """Check schema, static package and storage capabilities, then close the probe workers."""

    monitor = ReadinessMonitor(settings, db, load_published_site(settings))
    try:
        checks = await monitor.check()
        if not all(checks.values()):
            raise ValueError("Critical dependencies are unavailable")
    finally:
        await monitor.close()
    print("VeriQ database, schema, static package and configured storage checks are ready.")


async def _database_command(args: argparse.Namespace, settings: Settings, db: Database) -> None:
    """Dispatch commands that share an open installation database and its shutdown lifecycle."""
    if args.command == "serve-mcp":
        await _serve_mcp(settings, db)
        return
    if args.command == "bind-file-volume":
        await _bind_volume(settings, adopt=True)
        print("Verified the registered FILE artifact volume.")
        return
    if args.command == "migrate-report-artifacts":
        alias = orm_alias(settings)
        # Bind unmanaged models only after the registry is initialized.
        # pylint: disable-next=import-outside-toplevel
        from srv.reports.artifact_migration import migrate_report_artifacts

        print(
            json.dumps(await migrate_report_artifacts(alias, settings, args.limit, args.after_id))
        )
        return
    if args.command in {"backup", "restore", "rekey"}:
        await _storage_command(args, settings, db)
    elif args.command == "doctor":
        await _doctor(settings, db)
    elif args.command == "create-admin":
        await _create_admin(args, settings)
    elif args.command == "compile-worker":
        stop = asyncio.Event()
        _handle_stop_signals(stop)
        await server_compilation.serve_compiler(db, settings, stop, once=args.once)
    elif args.command == "agent-worker":
        if args.once:
            await agent_tasks.advance_tasks(db, settings)
        else:
            await agent_tasks.serve_agent_tasks(db, settings)
    else:
        async with (
            server_compilation.embedded_compilers(db, settings),
            replaying_operation_audits(db),
        ):
            await _serve_web(db, settings)


async def _run(args: argparse.Namespace, remember_settings: Callable[[Settings], None]) -> None:
    """Execute issuer, init, migrate, doctor, create-admin, or serve by subcommand.

    Uniformly manage the database lifecycle.
    """
    overrides = {
        field: getattr(args, field, None) for field in ("public_url", "host", "port", "environment")
    }
    if args.command == "issuer":
        _manage_issuer(args)
        return
    if args.command == "init":
        await _initialize_command(args, overrides, remember_settings)
        return
    settings = load_settings(args.config, overrides)
    remember_settings(settings)
    if args.command == "migrate":
        await migrate(settings)
        print("VeriQ database migration complete.")
        return
    if args.command == "rotate-master-key":
        key_operations.rotate_configuration(settings, args.output, args.new_key_id)
        print(
            "VeriQ key rotation configuration created. Keep previous keys and switch configuration before rekeying."
        )
        return
    if args.command == "rekey":
        key_operations.validate_rekey_request(
            services_stopped=args.services_stopped, limit=args.limit
        )
    db = Database(settings)
    try:
        await _database_command(args, settings, db)
    finally:
        await db.close()


def _handle_stop_signals(stop: asyncio.Event) -> None:
    """Direct both supported termination signals to the owning worker’s shutdown event."""
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)


async def _serve_web(db: Database, settings: Settings) -> None:
    """Run the control-plane listener and reclaim requests and background components on exit.

    Leaving the caller to close local workers and the database.
    """

    application = asgi.make_asgi_app(settings, db)
    # The collector imports ORM models and needs the registry initialized by the ASGI factory.
    # pylint: disable-next=import-outside-toplevel
    from srv.persistence.attachment_worker import serve_attachment_worker

    # pylint: disable-next=import-outside-toplevel
    from srv.quality.system_log_worker import serve_system_log_worker

    # pylint: disable-next=import-outside-toplevel
    from srv.resources.services.requirement_parsing_worker import serve_requirement_parsing

    server = asgi.control_server(application, settings.host, settings.port)
    workers = [
        asyncio.create_task(agent_tasks.serve_agent_tasks(db, settings)),
        asyncio.create_task(serve_system_log_worker(settings)),
        asyncio.create_task(serve_attachment_worker(settings)),
        asyncio.create_task(serve_requirement_parsing(settings)),
    ]
    transport = asyncio.create_task(server.serve())
    stop = asyncio.Event()
    shutdown = asyncio.create_task(stop.wait())
    try:
        _handle_stop_signals(stop)
        completed, _ = await asyncio.wait(
            (shutdown, transport, *workers), return_when=asyncio.FIRST_COMPLETED
        )
        for worker in workers:
            if worker in completed:
                worker.result()
        if transport in completed:
            transport.result()
            if not server.started:
                raise RuntimeError("Django control listener did not start")
    finally:
        server.should_exit = True
        for worker in workers:
            worker.cancel()
        shutdown.cancel()
        await asyncio.gather(*workers, shutdown, return_exceptions=True)
        try:
            await asyncio.gather(transport, return_exceptions=True)
        finally:
            await application.close()


def _run_command(args: argparse.Namespace) -> None:
    configure_logging()
    with use_trace(new_trace()):
        asyncio.run(run(args))


def _argument_parser() -> argparse.ArgumentParser:
    """Register the supported operator commands and their required parameters."""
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
    sub.add_parser("init").add_argument(
        "--require-migrated",
        action="store_true",
        help="Require the installed release head and skip DDL",
    )
    sub.add_parser("migrate")
    sub.add_parser("serve")
    sub.add_parser("serve-mcp", help="Serve the employee MCP endpoint")
    sub.add_parser("doctor")
    sub.add_parser(
        "bind-file-volume", help="Verify historical FILE evidence and bind its original volume"
    )
    migrate_artifacts = sub.add_parser(
        "migrate-report-artifacts",
        help="Copy a batch of historical FILE report evidence to shared storage",
    )
    migrate_artifacts.add_argument("--limit", type=int, default=50)
    migrate_artifacts.add_argument("--after-id", type=int, default=0)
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
    return parser


def main() -> None:
    """Parse veriq_server subcommands and run the async entry point; on sensitive validation failure.

    Print only a fixed short error message and do not echo the input.
    """
    parser = _argument_parser()
    try:
        if sys.platform.startswith("linux"):
            if ctypes.CDLL(None, use_errno=True).prctl(15, b"veriq", 0, 0, 0) != 0:
                raise OSError("VeriQ process identity could not be set")
        _run_command(parser.parse_args())
    except (ValidationError, ValueError, Problem, OSError):
        # Validation exceptions may carry raw input such as keys; the terminal returns only a fixed failure notice, and
        # converting the exception to a string for the operator is forbidden.
        parser.exit(
            1, "VeriQ command failed. Check configuration, file permissions and command inputs.\n"
        )
    # Keep arbitrary dependency diagnostics out of the operator-facing failure message.
    except Exception:  # pylint: disable=broad-exception-caught
        parser.exit(1, "VeriQ command failed. Check database availability and migration status.\n")


if __name__ == "__main__":
    main()
