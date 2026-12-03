"""从配置文件、环境变量及命令参数分别提供设置，检查命令行初始化、重启及失败时的磁盘状态。"""

import asyncio
import json
import os
import sys
from argparse import Namespace
from contextlib import suppress

import httpx
import pytest
from pydantic import ValidationError

import srv.config.settings
from srv.config import cli
from srv.operations.models import InstallationRow
from srv.persistence.django_orm import orm_alias
from srv.config.settings import Settings, load_settings


def test_mysql_url_preserves_encoded_credentials_and_tls_options():
    """确认标准连接地址的转义密码、IPv6 和 TLS 参数被独立解码，审计诊断只保留数据库身份。"""
    from srv.persistence.mysql_url import parse_mysql_url

    raw = (
        "mysql://employee:p%40ss%2Bword@[::1]:3307/veriq_test?ssl_ca=%2Ftrust%2Fca.pem"
    )
    address = parse_mysql_url(raw)
    assert (address.host, address.port, address.database) == ("::1", 3307, "veriq_test")
    assert address.username == "employee" and address.password == "p@ss+word"
    assert address.query == {"ssl_ca": "/trust/ca.pem"}
    assert "p@ss+word" not in repr(address)


@pytest.mark.parametrize(
    "url",
    [
        "mysql://user:private@localhost/",
        "mysql://user:private@localhost/db?unix_socket=a&unix_socket=b",
        "mysql://user:private@localhost/db#fragment",
        "mysql://user:private@localhost:invalid/db",
        "mysql://user:private@localhost/db%2Fother",
    ],
)
def test_mysql_url_rejects_ambiguous_targets_without_credentials_in_errors(url):
    """拒绝缺少库名、重复选项和歧义地址，确保驱动连接与独立库保护使用同一个解析结果。"""
    from srv.persistence.mysql_url import parse_mysql_url

    with pytest.raises(ValueError) as error:
        parse_mysql_url(url)
    assert "private" not in str(error.value)


@pytest.mark.parametrize("replace", [False, True])
def test_private_file_sync_failure_preserves_published_state(
    tmp_path, monkeypatch, replace
):
    """模拟文件写完后同步失败，首次创建须可重试；更新已有配置时，读者仍可取得原来的完整字节。"""
    path = tmp_path / "operator.json"
    if replace:
        path.write_bytes(b"original")

    def fail_sync(_fd):
        raise OSError("storage unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", fail_sync)
        with pytest.raises(OSError, match="storage unavailable"):
            cli.secure_write(path, "新配置", replace=replace)
    assert list(tmp_path.iterdir()) == ([path] if replace else [])
    if replace:
        assert path.read_bytes() == b"original"
    cli.secure_write(path, "新配置", replace=replace)
    assert path.read_text(encoding="utf-8") == "新配置"
    assert path.stat().st_mode & 0o777 == 0o600
    with pytest.raises(FileExistsError):
        cli.secure_write(path, "later")
    assert path.read_text(encoding="utf-8") == "新配置"


def test_settings_precedence_and_secret_validation(tmp_path, monkeypatch):
    """从文件、环境变量及调用参数指定不同端口，核对覆盖顺序、生产地址要求和设置对象隐藏凭据的行为。"""
    path = tmp_path / "config.json"
    path.write_text(
        json.dumps(
            {
                "database_url": "mysql://u:p@localhost/veriq_test",
                "public_url": "https://file.example.com",
                "master_key": "a" * 64,
                "signing_key": "b" * 64,
                "port": 8001,
            }
        )
    )
    monkeypatch.setenv("VERIQ_PORT", "8002")
    assert load_settings(path).port == 8002
    assert load_settings(path, {"port": 8003}).port == 8003
    assert load_settings(path).public_url == "https://file.example.com"
    assert "mysql://" not in repr(load_settings(path))
    with pytest.raises(ValidationError):
        Settings(
            database_url="mysql://u:p@localhost/veriq_test",
            public_url="http://public.example.com",
            master_key="a" * 64,
            signing_key="b" * 64,
        )


async def test_real_cli_init_migrate_create_admin_and_serve(site, tmp_path):
    """使用独立子进程从初始化走到启动服务，验证密钥文件权限、中断后的恢复以及真实健康检查响应。"""
    # 命令行用例复用 HTTP 夹具负责清理的专用测试库，并用独立监听端口让两套服务在用例期间并存。
    _, database = site
    env = os.environ.copy()
    env["VERIQ_DATABASE_URL"] = database.settings.database_url.get_secret_value()
    artifacts = (tmp_path / "artifacts").resolve()
    env["VERIQ_ARTIFACT_DIRECTORY"] = str(artifacts)
    port = os.environ.get("VERIQ_TEST_CLI_PORT", "18890")
    public_url = f"http://127.0.0.1:{port}"
    path = tmp_path / "veriq.json"

    async def command(*args, stdin_text=None, expected_exit=0):
        p = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "veriq_server",
            "--config",
            str(path),
            *args,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await p.communicate(
            stdin_text.encode() if stdin_text else None
        )
        failure = "Operator command failed (output withheld to protect secrets)"
        assert p.returncode == expected_exit, failure
        assert env["VERIQ_DATABASE_URL"].encode() not in stdout + stderr
        return stdout.decode()

    await command("--public-url", public_url, "--environment", "development", "init")
    assert path.stat().st_mode & 0o777 == 0o600
    secret_path = path.with_suffix(".installation-secret")
    assert secret_path.stat().st_mode & 0o777 == 0o600
    original = path.read_bytes()
    secret_path.unlink()  # 删去安装密钥模拟配置先落盘后的中断，重跑 init 应补齐密钥并逐字节保留原来的配置文件。
    await command("init")
    assert path.read_bytes() == original
    await command("migrate")
    await command(
        "create-admin",
        "--email",
        "cli@example.com",
        "--display-name",
        "CLI Admin",
        stdin_text="CLI password 123!\nCLI password 123!\n",
    )
    assert not secret_path.exists()
    await command("doctor", expected_exit=1)
    assert not artifacts.exists()
    artifacts.mkdir(mode=0o700)
    await command("doctor")
    assert not list(artifacts.iterdir())
    p = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "veriq_server",
        "--config",
        str(path),
        "--port",
        port,
        "serve",
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        # 回环验收直接连接本次启动的进程，系统代理可能在监听就绪前返回 502，不能用该响应冒充服务已启动。
        # 启动时的连接拒绝和 TCP 握手超时共用同一截止时间，收到响应后继续检查真实状态及版本。
        async with httpx.AsyncClient(base_url=public_url, trust_env=False) as other:
            try:
                async with asyncio.timeout(30):
                    while p.returncode is None:
                        try:
                            response = await other.get("/api/v1/setup")
                            break
                        except (httpx.ConnectError, httpx.ConnectTimeout):
                            await asyncio.sleep(0.05)
                    else:
                        pytest.fail(
                            f"CLI serve exited before startup (code {p.returncode})"
                        )
            except TimeoutError:
                pytest.fail(
                    "CLI serve did not open its loopback port within 30 seconds"
                )
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("application/json")
            assert response.json()["data"]["initialized"] is True
            assert (await other.get("/api/v1/health/live")).status_code == 200
            ready = await other.get("/health/ready")
            assert ready.status_code == 200
            assert ready.json()["data"]["status"] == "ok"
            assert all(ready.json()["data"]["checks"].values())
            installation = await InstallationRow.objects.using(
                orm_alias(database.settings)
            ).aget(singleton_key=1)
            assert installation.has_file_volume_id
            assert (
                artifacts / ".veriq-volume"
            ).read_text() == installation.file_volume_id
    finally:
        if p.returncode is None:
            with suppress(ProcessLookupError):
                p.terminate()
        await p.communicate()


def test_incomplete_or_plaintext_production_smtp_is_rejected():
    """
    直接校验生产邮件设置的发件地址与成套选项，保留固定错误，并确认合法地址在启用加密时能够通过。
    """
    values = {
        "database_url": "mysql://u:p@localhost/veriq_test",
        "public_url": "https://veriq.example.com",
        "master_key": "a" * 64,
        "signing_key": "b" * 64,
    }
    for sender in (None, "", "invalid", "sender@example.com\r", "sender@example.com\n"):
        with pytest.raises(ValidationError) as invalid:
            Settings(**values, smtp_host="smtp.example.com", smtp_from=sender)
        assert (
            invalid.value.errors()[0]["msg"]
            == "Value error, SMTP requires a valid sender address"
        )
    with pytest.raises(ValidationError, match="Production SMTP requires TLS"):
        Settings(
            **values,
            smtp_host="smtp.example.com",
            smtp_from="sender@example.com",
            smtp_security="none",
        )
    with pytest.raises(
        ValidationError, match="SMTP username and password must be configured together"
    ):
        Settings(
            **values,
            smtp_host="smtp.example.com",
            smtp_from="sender@example.com",
            smtp_username="user",
        )
    with pytest.raises(
        ValidationError, match="SMTP host is required when delivery is configured"
    ):
        Settings(**values, smtp_from="sender@example.com")
    valid = Settings(
        **values,
        smtp_host="smtp.example.com",
        smtp_from="sender@example.com",
        smtp_security="tls",
    )
    assert valid.smtp_from == "sender@example.com" and valid.smtp_security == "tls"


def test_resolve_settings_reads_every_declared_environment_field(tmp_path, monkeypatch):
    """
    以模型公开字段集合核对原始配置合并行为，覆盖结构化环境值、未知环境键和只读输入文件。
    """
    path = tmp_path / "all-fields.json"
    original = json.dumps(
        {
            "port": 8001,
            "public_url": "https://file.example.com",
            "server_compiler_release_dirs": {"0.1.0": "/file/engine"},
            "dataset_connections": {},
        }
    ).encode()
    path.write_bytes(original)
    expected = {key: f"from-env-{key}" for key in dict(Settings.model_fields)}
    expected["previous_master_keys"] = {"older": "a" * 64}
    expected["ai_allowed_base_urls"] = ["https://allowed.example.com"]
    expected["server_compiler_release_dirs"] = {"0.1.0": "/opt/veriq/engines/0.1.0"}
    expected["employee_oauth"] = {
        "issuer": "https://oauth.example.com",
        "audience": "veriq-api",
        "client_id": "veriq-desktop",
        "jwks_url": "https://oauth.example.com/jwks",
        "introspection_url": "https://oauth.example.com/introspect",
        "introspection_client_id": "veriq-resource",
        "introspection_client_secret": "synthetic-only",
        "subjects": {"employee": "11111111-1111-4111-8111-111111111111"},
    }
    expected["dataset_connections"] = {
        "orders": {
            "workspace_id": "workspace",
            "environment_version_id": "environment",
            "origin": "https://data.example.com",
            "address": "10.0.1.2",
            "allow_private": True,
            "routes": {"/orders": ["GET"]},
            "user_ids": ["reader"],
            "identity_id": "reader",
        }
    }
    expected["employee_oauth"] = {
        "issuer": "https://identity.example.com",
        "audience": "veriq-api",
        "client_id": "desktop-client",
        "jwks_url": "https://identity.example.com/keys",
        "introspection_url": "https://identity.example.com/introspect",
        "introspection_client_id": "resource-client",
        "introspection_client_secret": "synthetic-introspection-secret",
        "subjects": {"employee": "11111111-1111-4111-8111-111111111111"},
    }
    expected["mcp"] = {
        "resource_url": "https://control.example.com/mcp",
        "oauth": {
            **expected["employee_oauth"],
            "audience": "https://control.example.com/mcp",
        },
    }
    for key, value in expected.items():
        monkeypatch.setenv(
            "VERIQ_" + key.upper(),
            value if isinstance(value, str) else json.dumps(value),
        )
    monkeypatch.setenv("VERIQ_UNKNOWN_SETTINGS_FIELD", "ignored")
    actual = srv.config.settings.resolve_settings_values(
        path, {"port": 8003, "public_url": None}
    )
    assert actual == {**expected, "port": 8003}
    overrides = {"server_compiler_release_dirs": {}, "dataset_connections": {}}
    assert srv.config.settings.resolve_settings_values(path, overrides) == {
        **expected,
        **overrides,
    }
    assert path.read_bytes() == original


@pytest.mark.parametrize(
    "field",
    ["dataset_connections", "server_compiler_release_dirs", "employee_oauth", "mcp"],
)
def test_structured_environment_rejects_invalid_json(tmp_path, monkeypatch, field):
    """环境变量携带结构化配置时必须给出完整的 JSON，语法错误应在合并阶段直接失败并保留原文件。"""
    monkeypatch.setenv("VERIQ_" + field.upper(), "{")
    with pytest.raises(json.JSONDecodeError):
        srv.config.settings.resolve_settings_values(tmp_path / "missing.json")


@pytest.mark.parametrize("resumed", [False, True])
async def test_init_resolves_all_effective_settings(tmp_path, monkeypatch, resumed):
    """分别执行全新和恢复初始化，在迁移入口捕获有效设置，核对显式参数、环境变量及磁盘密钥的优先级。"""

    class Captured(Exception):
        """迁移入口捕获到最终设置后用此异常中止命令，以便直接检查配置内容而无需更改数据库状态。"""

    config = tmp_path / "init.json"
    stored = {
        "database_url": "mysql://u:p@localhost/veriq_test",
        "public_url": "https://file.example.com",
        "master_key": "a" * 64,
        "signing_key": "b" * 64,
        "host": "file-host",
        "port": 8001,
    }
    if resumed:
        config.write_text(json.dumps(stored))
        config.with_suffix(".installation-secret").write_text(
            "existing-operator-secret"
        )
    monkeypatch.setenv("VERIQ_DATABASE_URL", stored["database_url"])
    monkeypatch.setenv("VERIQ_PUBLIC_URL", "https://env.example.com")
    monkeypatch.setenv("VERIQ_PORT", "8002")
    monkeypatch.setenv("VERIQ_SESSION_HOURS", "24")
    monkeypatch.setenv("VERIQ_MASTER_KEY", "c" * 64)
    monkeypatch.setenv("VERIQ_SIGNING_KEY", "d" * 64)
    monkeypatch.setenv("VERIQ_AUDIT_SPOOL_DIRECTORY", str(tmp_path / "audit-spool"))
    monkeypatch.setenv("VERIQ_SMTP_HOST", "smtp.example.com")
    monkeypatch.setenv("VERIQ_SMTP_FROM", "sender@example.com")
    monkeypatch.setenv("VERIQ_SMTP_PASSWORD", "synthetic-password")
    monkeypatch.setenv("VERIQ_SMTP_USERNAME", "synthetic-user")
    captured = []

    async def capture(settings):
        captured.append(settings)
        raise Captured

    monkeypatch.setattr(cli, "migrate", capture)
    with pytest.raises(Captured):
        await cli.run(
            Namespace(
                command="init",
                config=config,
                host="cli-host",
                port=8003,
                public_url="https://cli.example.com",
                environment=None,
            )
        )
    settings = captured[0]
    assert (settings.host, settings.port, settings.session_hours) == (
        "cli-host",
        8003,
        24,
    )
    assert settings.public_url == "https://cli.example.com"
    assert settings.master_key.get_secret_value() == "c" * 64
    assert settings.signing_key.get_secret_value() == "d" * 64
    assert (
        settings.smtp_host == "smtp.example.com"
        and settings.smtp_username.get_secret_value() == "synthetic-user"
    )
    persisted = json.loads(config.read_text())
    if resumed:
        assert persisted["master_key"] == stored["master_key"]
        assert persisted["signing_key"] == stored["signing_key"]
        assert persisted["host"] == "cli-host" and persisted["port"] == 8003
        assert (
            persisted["session_hours"] == 24
            and persisted["smtp_host"] == "smtp.example.com"
        )
    else:
        assert (
            persisted["master_key"] == "c" * 64 and persisted["signing_key"] == "d" * 64
        )
        assert persisted["port"] == 8003 and persisted["session_hours"] == 24
        assert persisted["smtp_host"] == "smtp.example.com"


@pytest.mark.parametrize(
    "bad_field,bad_value",
    [("VERIQ_MASTER_KEY", "bad-key"), ("VERIQ_SMTP_HOST", "smtp.example.com")],
)
async def test_init_validates_environment_before_writes(
    tmp_path, monkeypatch, bad_field, bad_value
):
    """分别从环境变量提供格式错误的密钥和不完整的邮件配置，核对初始化失败时配置文件尚未写入。"""
    config = tmp_path / "invalid.json"
    monkeypatch.setenv("VERIQ_DATABASE_URL", "mysql://u:p@localhost/veriq_test")
    monkeypatch.setenv(bad_field, bad_value)
    with pytest.raises(ValidationError):
        await cli.run(
            Namespace(
                command="init",
                config=config,
                host=None,
                port=None,
                public_url="https://veriq.example.com",
                environment=None,
            )
        )
    assert not config.exists()


def test_keyring_file_environment_and_explicit_override_precedence(
    tmp_path, monkeypatch
):
    """依次由配置文件、环境变量与显式参数提供不同的历史密钥，核对每个来源生效时的标识和原始密钥值。"""
    path = tmp_path / "keyring.json"
    values = {
        "database_url": "mysql://u:p@localhost/veriq_test",
        "public_url": "https://example.test",
        "master_key": "a" * 64,
        "master_key_id": "active",
        "signing_key": "b" * 64,
        "previous_master_keys": {"old": "c" * 64},
    }
    path.write_text(json.dumps(values))
    assert (
        load_settings(path).previous_master_keys["old"].get_secret_value() == "c" * 64
    )
    monkeypatch.setenv("VERIQ_PREVIOUS_MASTER_KEYS", json.dumps({"older": "d" * 64}))
    assert (
        load_settings(path).previous_master_keys["older"].get_secret_value() == "d" * 64
    )
    assert (
        load_settings(path, {"previous_master_keys": {"explicit": "e" * 64}})
        .previous_master_keys["explicit"]
        .get_secret_value()
        == "e" * 64
    )


async def test_cli_keyring_roundtrip_and_resumed_init_preserves_key_id_pair(
    site, tmp_path
):
    """通过真实命令行重复初始化密钥环，核对主密钥与标识成对保留且无效的历史密钥不会改写现有文件。"""
    _, db = site
    path = tmp_path / "ring.json"
    env = os.environ.copy()
    env.update(
        VERIQ_DATABASE_URL=db.settings.database_url.get_secret_value(),
        VERIQ_PUBLIC_URL="http://127.0.0.1",
        VERIQ_ENVIRONMENT="development",
        VERIQ_MASTER_KEY="a" * 64,
        VERIQ_MASTER_KEY_ID="active",
        VERIQ_SIGNING_KEY="b" * 64,
        VERIQ_PREVIOUS_MASTER_KEYS=json.dumps({"older": "c" * 64}),
    )

    async def command():
        p = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "veriq_server",
            "--config",
            str(path),
            "init",
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await p.communicate()
        for value in [
            "a" * 64,
            "b" * 64,
            "c" * 64,
            "d" * 64,
            env["VERIQ_PREVIOUS_MASTER_KEYS"],
        ]:
            assert value.encode() not in stdout + stderr
        return p.returncode

    assert await command() == 0
    first = json.loads(path.read_text())
    assert first["master_key_id"] == "active" and first["master_key"] == "a" * 64
    assert first["previous_master_keys"] == {"older": "c" * 64}
    env.update(
        VERIQ_MASTER_KEY="d" * 64,
        VERIQ_MASTER_KEY_ID="replacement",
        VERIQ_PREVIOUS_MASTER_KEYS=json.dumps({"active": "a" * 64, "older": "c" * 64}),
    )
    assert await command() == 0
    persisted = json.loads(path.read_text())
    assert {
        key: persisted[key]
        for key in ["master_key", "master_key_id", "previous_master_keys"]
    } == {
        key: first[key]
        for key in ["master_key", "master_key_id", "previous_master_keys"]
    }
    env["VERIQ_PREVIOUS_MASTER_KEYS"] = "invalid-secret-json"
    assert await command() == 1
    assert json.loads(path.read_text()) == persisted
