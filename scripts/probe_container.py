"""Verify an unpacked release with an isolated Compose project, including database and artifact readability.

The checks cover the real database, control-plane readiness, and artifact readability after container replacement.
"""

import argparse
import json
import os
from pathlib import Path
import re
from secrets import token_hex, token_urlsafe
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from typing import Any, cast
from urllib.error import HTTPError
from urllib.request import ProxyHandler, build_opener
from uuid import uuid4

from release_admission import read_admitted_manifest, verify_installation

_HTTP = build_opener(ProxyHandler({}))
# The official MySQL image grants its application user all database privileges on first boot.
# Exercise the documented production role split in the isolated acceptance project.
_RUNTIME_GRANTS = """
REVOKE ALL PRIVILEGES ON veriq.* FROM 'veriq'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON veriq.* TO 'veriq'@'%';
CREATE DATABASE veriq_monitor;
CREATE PROCEDURE veriq_monitor.read_trigger_signatures(IN target_schema VARCHAR(64))
SQL SECURITY DEFINER READS SQL DATA
SELECT trigger_name, event_object_table, action_timing, event_manipulation, action_order,
       action_statement, sql_mode, character_set_client, collation_connection, database_collation
FROM information_schema.triggers WHERE trigger_schema = 'veriq' AND trigger_schema = target_schema;
GRANT EXECUTE ON PROCEDURE veriq_monitor.read_trigger_signatures TO 'veriq'@'%';
"""
_ARTIFACT_PROBE = """
import asyncio
from hashlib import sha256
import json
from pathlib import Path
import shutil
import sys

import MySQLdb
from django.db import connections
from srv.config.settings import load_settings
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.persistence.schema_integrity import installed_heads, packaged_heads

settings = load_settings(Path("/etc/veriq/veriq.json"))
alias = orm_alias(settings)

def inspect_installation():
    from srv.reports.artifact_orm import native_artifact_store
    from srv.reports.services.artifact import FileArtifactStore

    connection = connections[alias]
    with connection.cursor() as cursor:
        cursor.execute("SELECT VERSION(), DATABASE()")
        version, database = cursor.fetchone()
        assert version.startswith("8.4.") and database == "veriq"
        cursor.execute("SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema=DATABASE()")
        assert cursor.fetchone() == (0,)
        cursor.execute("CALL veriq_monitor.read_trigger_signatures(DATABASE())")
        assert len(cursor.fetchall()) == 104
    heads = installed_heads(connection)
    assert heads == packaged_heads()
    store = native_artifact_store(
        alias, settings, "FILE", bind_actor="SYSTEM:COMPOSE-SMOKE" if sys.argv[1] == "write" else None,
    )
    assert isinstance(store, FileArtifactStore) and store.volume_id
    return store, heads

async def main():
    assert all(shutil.which(name) is None for name in ("node", "chromium", "google-chrome"))
    payload = b"veriq-compose-artifact-fixture"
    workspace = "11111111-1111-4111-8111-111111111111"
    digest = sha256(payload).hexdigest()
    store, heads = await run_orm_transaction(alias, inspect_installation, lock_installation=True)
    if sys.argv[1] == "write":
        await store.put(workspace, digest, payload)
    assert await store.read(workspace, digest, len(payload)) == payload
    print(json.dumps({"volumeId": store.volume_id, "sha256": digest,
                      "mysqlClientVersion": MySQLdb.get_client_info(), "schemaHeads": heads}))

asyncio.run(main())
"""


class _Compose:
    """Keep the build, containers, and named volume in one acceptance run with a unique project and image tag.

    The unique name and tag isolate concurrent tasks and user deployments.
    """

    def __init__(self, context: Path, private: Path) -> None:
        self.name = "veriq-smoke-" + uuid4().hex[:12]
        self.image = self.name + ":candidate"
        override = private / "compose-smoke.yaml"
        override.write_text(
            "services:\n"
            f"    api:\n        image: {self.image}\n"
            '        ports: !override ["127.0.0.1::8888"]\n'
            f"    migrate:\n        image: {self.image}\n"
            f"    bootstrap:\n        image: {self.image}\n",
            encoding="utf-8",
        )
        self.command = [
            "docker",
            "compose",
            "--ansi",
            "never",
            "-p",
            self.name,
            "-f",
            str(context / "deploy/compose.yaml"),
            "-f",
            str(override),
        ]
        self.env = _fixture_environment(private)

    def run(self, *args: str, capture: bool = False, contents: str | None = None) -> str:
        """Run the current project's Compose command with a bounded wait and capture output only when needed."""
        result = subprocess.run(
            [*self.command, *args],
            env=self.env,
            capture_output=capture,
            input=contents,
            check=True,
            text=True,
            timeout=360,
        )
        return result.stdout.strip() if capture else ""

    def api_url(self) -> str:
        """Read the host address from this release's loopback port and query the dynamic port again after recreation."""
        address = self.run("port", "api", "8888", capture=True)
        if not re.fullmatch(r"127\.0\.0\.1:[0-9]+", address):
            raise ValueError("Expected a private API port")
        return "http://" + address

    def identity(self) -> tuple[str, str]:
        """Read control-plane and database container identities to distinguish restart from recreation.

        A recreation can still reuse the same named volume.
        """
        return (
            self.run("ps", "--quiet", "api", capture=True),
            self.run("ps", "--quiet", "database", capture=True),
        )

    def artifact(self, mode: str) -> dict[str, Any]:
        """Call the artifact store inside the installed service image using the database-bound volume identity.

        The call writes or rechecks fixed synthetic bytes.
        """
        result = self.run(
            "exec",
            "-T",
            "api",
            "python",
            "-I",
            "-B",
            "-c",
            _ARTIFACT_PROBE,
            mode,
            capture=True,
        )
        return cast(dict[str, Any], json.loads(result))

    def clean(self) -> None:
        """Clean only this run's Compose network, containers, volumes, and exclusive image tag.

        The installation environment is left untouched.
        """
        self.run("down", "--volumes", "--remove-orphans")
        subprocess.run(
            ["docker", "image", "rm", self.image],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            timeout=30,
        )


def _fixture_environment(private: Path) -> dict[str, str]:
    """Store synthetic configuration and database passwords in a private temporary directory for declared mounts.

    Container service accounts can use this configuration only through the declared mounts.
    """
    password = token_urlsafe(24)
    migration_password = token_urlsafe(24)
    paths = {}
    for name, value in (("password", password), ("root-password", migration_password)):
        path = private / name
        path.write_text(value + "\n", encoding="utf-8")
        path.chmod(0o600)
        paths[name] = str(path)
    config = private / "configuration"
    config.mkdir()
    config.chmod(0o777)
    values = {
        "database_url": f"mysql://veriq:{password}@database:3306/veriq",
        "public_url": "https://veriq.example.com",
        "host": "0.0.0.0",
        "readiness_trigger_routine": True,
        "master_key": token_hex(32),
        "signing_key": token_hex(32),
        "artifact_directory": "/var/lib/veriq/artifacts",
    }
    path = config / "veriq.json"
    path.write_text(json.dumps(values), encoding="utf-8")
    path.chmod(0o644)
    migration = private / "migration"
    migration.mkdir(mode=0o755)
    migrate_config = migration / "veriq.json"
    values["readiness_trigger_routine"] = False
    values["database_url"] = f"mysql://root:{migration_password}@database:3306/veriq"
    migrate_config.write_text(json.dumps(values), encoding="utf-8")
    migrate_config.chmod(0o444)
    return {
        **os.environ,
        "COMPOSE_DISABLE_ENV_FILE": "1",
        "COMPOSE_PROFILES": "",
        "VERIQ_CONFIG_DIRECTORY": str(config),
        "VERIQ_MIGRATION_CONFIG_DIRECTORY": str(migration),
        "VERIQ_DB_PASSWORD_FILE": paths["password"],
        "VERIQ_DB_ROOT_PASSWORD_FILE": paths["root-password"],
    }


def _request(url: str, path: str, status: int) -> bytes:
    try:
        response = _HTTP.open(url + path, timeout=6)
    except HTTPError as error:
        response = error
    with response:
        if response.status != status:
            raise ValueError(f"{path} returned unexpected status {response.status}")
        return cast(bytes, response.read(65536))


def _ready(url: str) -> dict[str, bool]:
    """Wait for the readiness endpoint to pass database, migration, static, and storage checks together.

    Liveness success cannot replace this gate.
    """
    expected = {"database", "mysqlVersion", "schema", "static", "storage"}
    deadline = monotonic() + 45
    while monotonic() < deadline:
        try:
            ready = json.loads(_request(url, "/health/ready", 200))["data"]
        except (OSError, ValueError):
            sleep(0.25)
            continue
        checks = ready["checks"]
        if (
            ready["status"] != "ok"
            or not expected <= checks.keys()
            or any(value is not True for value in checks.values())
        ):
            raise ValueError("Compose readiness is incomplete")
        return cast(dict[str, bool], checks)
    raise ValueError("Compose API did not become ready")


def _probe(project: _Compose, build: dict[str, Any]) -> dict[str, bool]:
    """Check live production routes and release identity, then read state from the initialized database.

    This is enough to detect a database volume lost on restart.
    """
    url = project.api_url()
    checks = _ready(url)
    _request(url, "/health/live", 200)
    _request(url, "/reports", 200)
    _request(url, "/api/v1/missing", 404)
    _request(url, "/assets/missing.js", 404)
    actual = json.loads(_request(url, "/api/v1/build-info", 200))["data"]
    if actual != build:
        raise ValueError("Compose API build identity differs from the release wheel")
    setup = json.loads(_request(url, "/api/v1/setup", 200))["data"]
    if setup["initialized"] is not True:
        raise ValueError("Compose database lost its initialized installation")
    return checks


def _exercise(project: _Compose, build: dict[str, Any], image: str | None = None) -> dict[str, Any]:
    """Run migration, initialization, and startup probes on one release image, then recheck data.

    Original persistent data and byte digests are verified separately after restart and recreation.
    """
    config = json.loads(project.run("config", "--format", "json", capture=True))
    mysql = config["services"]["database"]["image"]
    if not re.fullmatch(r"mysql:8\.4\.\d+@sha256:[0-9a-f]{64}", mysql):
        raise ValueError("Compose database must use a pinned MySQL 8.4 image")
    if image:
        # Resolve the locally loaded deployment image, then tag only the isolated probe project.
        identity = subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", "--", image], text=True
        )
        subprocess.run(["docker", "image", "tag", identity.strip(), project.image], check=True)
    else:
        project.run("build", "api")
    project.run("up", "--wait", "--wait-timeout", "120", "database")
    project.run(
        "exec",
        "-T",
        "database",
        "sh",
        "-ec",
        'MYSQL_PWD="$(cat /run/secrets/mysql_root_password)" exec mysql --protocol=socket -uroot',
        contents=_RUNTIME_GRANTS,
    )
    project.run("run", "--no-deps", "--rm", "-T", "migrate")
    project.run("run", "--no-deps", "--rm", "-T", "bootstrap")
    password = token_urlsafe(24)
    project.run(
        "run",
        "--no-deps",
        "--rm",
        "-T",
        "bootstrap",
        "create-admin",
        "--email",
        "compose-smoke@example.com",
        "--display-name",
        "Compose smoke",
        contents=f"{password}\n{password}\n",
    )
    project.run("up", "--no-build", "--wait", "--wait-timeout", "120", "api")
    checks = {"initial": _probe(project, build)}
    artifact = project.artifact("write")
    initial = project.identity()
    project.run("restart", "api")
    checks["restart"] = _probe(project, build)
    if project.identity() != initial or project.artifact("read") != artifact:
        raise ValueError("Compose restart did not retain the original containers and artifact")
    project.run("down", "--remove-orphans")
    project.run("up", "--no-build", "--wait", "--wait-timeout", "120", "api")
    checks["recreate"] = _probe(project, build)
    recreated = project.identity()
    if any(before == after for before, after in zip(initial, recreated, strict=True)):
        raise ValueError("Compose recreation must replace both API and database containers")
    if project.artifact("read") != artifact:
        raise ValueError("Compose recreation did not retain the registered volume and artifact")
    return {
        "apiImageId": subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", project.image], text=True
        ).strip(),
        "mysqlImage": mysql,
        "mysqlVersion": project.run("exec", "-T", "database", "mysqld", "--version", capture=True),
        "mysqlClientVersion": artifact["mysqlClientVersion"],
        "schemaHeads": artifact["schemaHeads"],
        "readiness": checks,
        "artifactSha256": artifact["sha256"],
        "apiRestarted": True,
        "apiAndDatabaseRecreated": True,
    }


def main() -> None:
    """Build an isolated acceptance project from the unpacked release and save Compose evidence after cleanup.

    The formal release record and its signing boundary are preserved.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("release", type=Path)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument(
        "--image", help="Test a locally loaded deployment image against this release"
    )
    parser.add_argument(
        "--require-ssh", action="store_true", help="Verify the SSH log client in the running API"
    )
    args = parser.parse_args()
    context = args.release.resolve()
    verify_installation(context)
    manifest = read_admitted_manifest(context / "release.json")
    with TemporaryDirectory(prefix="veriq-compose-smoke-") as directory:
        project = _Compose(context, Path(directory))
        try:
            report = _exercise(project, manifest["wheel"]["buildInfo"], args.image)
            if args.require_ssh:
                report["sshClient"] = project.run(
                    "exec",
                    "-T",
                    "api",
                    "sh",
                    "-ec",
                    "id -u && command -v ssh && ssh -V 2>&1",
                    capture=True,
                )
        except (OSError, ValueError, subprocess.SubprocessError):
            project.run("logs", "--tail", "30", "database", "migrate", "api")
            raise
        finally:
            project.clean()
    report.update(
        scope="compose-runtime-smoke",
        buildId=manifest["buildId"],
        wheelSha256=manifest["wheel"]["sha256"],
    )
    args.evidence.parent.mkdir(parents=True, exist_ok=True)
    args.evidence.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("Pinned Compose release runtime checks passed")


if __name__ == "__main__":
    main()
