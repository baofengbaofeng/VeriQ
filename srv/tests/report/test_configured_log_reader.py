"""Exercise admission and bounded reads for workspace-managed log destinations."""

import asyncio
from base64 import b64encode
from datetime import UTC, datetime
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from srv.quality.system_log_sources import SystemLogSourceError

RUN = "11111111-1111-4111-8111-111111111111"
OTHER_RUN = "22222222-2222-4222-8222-222222222222"
WINDOW = {
    "run_id": RUN.upper(),
    "start": datetime(2026, 12, 4, 10, tzinfo=UTC),
    "end": datetime(2026, 12, 4, 11, tzinfo=UTC),
}
AUTH_KEY = "synthetic-elk-key"
HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFxS2ny2a5nI6JSMyuZFAiAFL4O6t8Q4hmEn6J88lCOH"


def policy(*, root=None):
    return {
        "roots": [str(root)] if root else [],
        "https_origins": ["https://logs.example.test"],
        "ssh_hosts": {"ssh.example.test:2222": HOST_KEY},
    }


def row(message, *, run=RUN, instant="2026-12-04T18:15:00+08:00"):
    return {"veriqRunId": run, "timestamp": instant, "message": message}


def write_rows(path, *rows):
    path.write_text("".join(json.dumps(item) + "\n" for item in rows), encoding="utf-8")


@pytest.fixture
def reader():
    from srv.quality import configured_log_reader

    return configured_log_reader


@pytest.mark.parametrize(
    ("kind", "config"),
    [
        ("ELK", {"url": "https://logs.example.test/user-path", "indices": ["a"]}),
        ("ELK", {"url": "https://logs.example.test/", "indices": ["a*"]}),
        ("ELK", {"url": "https://logs.example.test.evil", "indices": ["a"]}),
        ("ELK", {"url": "https://logs.example.test", "indices": ["a,b"]}),
        ("ELK", {"url": "https://user@logs.example.test", "indices": ["a"]}),
        ("ELK", {"url": "https://logs.example.test", "indices": ["_all"]}),
        ("ELK", {"url": "https://logs.example.test", "indices": ["."]}),
        ("ELK", {"url": "https://logs.example.test", "indices": ["a", "a"]}),
        ("SSH", {"host": "ssh.example.test", "port": 22, "username": "reader", "paths": ["/a"]}),
        ("SSH", {"host": "ssh.example.test", "port": 2222, "username": "a b", "paths": ["/a"]}),
        (
            "SSH",
            {"host": "ssh.example.test", "port": 2222, "username": "reader", "paths": ["/a/../b"]},
        ),
        ("LOCAL", {"paths": ["/tmp/root-peer/file.jsonl"]}),
        ("LOCAL", {"paths": ["/tmp/root/subdir/../file.jsonl"]}),
    ],
)
def test_rejects_nonexact_or_unapproved_destinations(reader, kind, config):
    with pytest.raises(ValueError):
        reader.validate_log_destination(kind, config, **policy(root="/tmp/root"))


async def test_local_read_retains_other_files_if_one_is_unavailable(reader, tmp_path):
    root = tmp_path.resolve()
    earlier, later, missing = [root / name for name in ("earlier", "later", "missing")]
    write_rows(earlier, row("first token=hidden-token"), row("wrong", run=OTHER_RUN))
    write_rows(
        later,
        row("last", instant="2026-12-04T11:00:00Z"),
        row("ambiguous", instant="2026-12-04T11:00:00"),
    )
    config = {"paths": [str(later), str(missing), str(earlier)]}
    result = await reader.read_configured_logs("LOCAL", config, None, **policy(root=root), **WINDOW)
    assert [event.message for event in result] == ["first token=***", "last"]
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await reader.check_configured_log("LOCAL", config, None, **policy(root=root))
    await reader.check_configured_log(
        "LOCAL", {"paths": [str(earlier), str(later)]}, None, **policy(root=root)
    )


async def test_local_does_not_follow_a_symlink_inside_an_approved_root(reader, tmp_path):
    root = tmp_path.resolve()
    alias = root / "alias"
    target = root / "target"
    write_rows(target, row("inaccessible through alias"))
    alias.symlink_to(target)
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await reader.read_configured_logs(
            "LOCAL", {"paths": [str(alias)]}, None, **policy(root=root), **WINDOW
        )


async def test_elk_queries_only_exact_indices_and_connection_check_requests_no_events(
    reader, monkeypatch
):
    requests = []
    client = httpx.AsyncClient

    async def upstream(request):
        requests.append(
            (str(request.url), request.headers["authorization"], json.loads(request.content))
        )
        rows = (
            []
            if requests[-1][2]["size"] == 0
            else [
                {"_source": row(f"actual {AUTH_KEY}")},
                {"_source": row("wrong", run=OTHER_RUN)},
                {"_source": row("early", instant="2026-12-04T09:00:00Z")},
            ]
        )
        # Streaming response content is required because the reader enforces its raw-byte limit.
        return httpx.Response(
            200, stream=httpx.ByteStream(json.dumps({"hits": {"hits": rows}}).encode())
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(upstream), **kwargs),
    )
    config = {"url": "https://logs.example.test", "indices": ["service-a", "service-b"]}
    result = await reader.read_configured_logs("ELK", config, AUTH_KEY, **policy(), **WINDOW)
    await reader.check_configured_log("ELK", config, AUTH_KEY, **policy())
    assert [event.message for event in result] == ["actual [REDACTED]"]
    assert [(url, auth) for url, auth, body in requests] == [
        ("https://logs.example.test/service-a,service-b/_search", "ApiKey synthetic-elk-key"),
        ("https://logs.example.test/service-a,service-b/_search", "ApiKey synthetic-elk-key"),
        ("https://logs.example.test/service-a,service-b/_search", "ApiKey synthetic-elk-key"),
    ]
    assert requests[0][2]["size"] == 250
    assert requests[2][2]["size"] == 0 and requests[2][2]["query"] == {"match_none": {}}


async def test_elk_rejects_an_unreadable_operator_ca_bundle(reader, tmp_path):
    config = {"url": "https://logs.example.test", "indices": ["service-a", "service-b"]}
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await reader.check_configured_log(
            "ELK", config, AUTH_KEY, **policy(), ca_bundle=str(tmp_path / "missing.pem")
        )


async def test_elk_basic_auth_covers_both_checks_and_collection(reader, monkeypatch):
    calls = []
    client = httpx.AsyncClient
    password = "synth:et ic-秘密"
    authorization = "Basic " + b64encode(f"collector:{password}".encode()).decode()

    async def upstream(request):
        calls.append(request.headers["authorization"])
        hits = []
        if json.loads(request.content)["size"]:
            hits = [{"_source": row(f"sensitive {password} and {authorization}")}]
        return httpx.Response(
            200, stream=httpx.ByteStream(json.dumps({"hits": {"hits": hits}}).encode())
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(upstream), **kwargs),
    )
    config = {
        "url": "https://logs.example.test",
        "indices": ["service-a", "service-b"],
        "auth": "BASIC",
        "username": "collector",
    }
    await reader.check_configured_log("ELK", config, password, **policy())
    events = await reader.read_configured_logs("ELK", config, password, **policy(), **WINDOW)
    assert calls == [authorization] * 3
    assert len(events) == 1 and password not in events[0].message
    assert authorization.split()[1] not in events[0].message


@pytest.fixture
def sftp_subsystem(monkeypatch):
    executable = next(
        (
            path
            for path in ("/usr/libexec/sftp-server", "/usr/lib/openssh/sftp-server")
            if Path(path).is_file()
        ),
        None,
    )
    if not executable:
        pytest.skip("OpenSSH sftp-server is required for the subsystem test")
    real_spawn = asyncio.create_subprocess_exec
    calls = []

    async def subsystem(*args, **kwargs):
        assert args[0] == "ssh" and "-s" in args and args[-2:] == ("ssh.example.test", "sftp")
        parsed = dict(argument.split("=", 1) for argument in args if "=" in argument)
        assert (
            parsed["StrictHostKeyChecking"] == "yes"
            and parsed["GlobalKnownHostsFile"] == "/dev/null"
        )
        assert parsed["IdentityAgent"] == "none"
        assert (
            Path(parsed["UserKnownHostsFile"]).read_text()
            == f"[ssh.example.test]:2222 {HOST_KEY}\n"
        )
        identity = Path(args[args.index("-i") + 1])
        assert identity.stat().st_mode & 0o777 == 0o600
        calls.append(SimpleNamespace(path=identity, key=identity.read_text()))
        return await real_spawn(executable, "-R", **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", subsystem)
    return calls


async def test_ssh_reads_remote_tail_without_links_or_shell_and_cleans_key(
    reader, tmp_path, sftp_subsystem
):
    root = tmp_path.resolve()
    first, second, link = [root / name for name in ("first log", "second log", "link")]
    write_rows(first, row("outside byte budget"))
    with first.open("ab") as file:
        file.write(b"x" * (3 * 1024 * 1024) + b"\n")
        file.write(json.dumps(row("remote password=private-password")).encode() + b"\n")
    write_rows(second, row("second remote", instant="2026-12-04T10:20:00Z"))
    link.symlink_to(second)
    settings = {
        "host": "ssh.example.test",
        "port": 2222,
        "username": "reader",
        "paths": [str(first), str(link), str(second)],
    }
    key = (
        "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-material\n-----END OPENSSH PRIVATE KEY-----"
    )
    result = await reader.read_configured_logs("SSH", settings, key, **policy(), **WINDOW)
    assert [event.message for event in result] == ["remote password=***", "second remote"]
    assert len(sftp_subsystem) == 1 and sftp_subsystem[0].key == key + "\n"
    assert not sftp_subsystem[0].path.exists()
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await reader.check_configured_log("SSH", settings, key, **policy())
    await reader.check_configured_log("SSH", settings | {"paths": [str(second)]}, key, **policy())


async def test_ssh_timeout_terminates_a_stalled_subsystem_and_removes_key(
    reader, tmp_path, sftp_subsystem, monkeypatch
):
    path = tmp_path.resolve() / "service.log"
    write_rows(path, row("expected log"))
    settings = {
        "host": "ssh.example.test",
        "port": 2222,
        "username": "reader",
        "paths": [str(path)],
    }
    key = (
        "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-material\n-----END OPENSSH PRIVATE KEY-----"
    )
    real_request = reader._SftpClient.request
    requests = []

    async def stalled_request(self, operation, *args):
        requests.append(operation.name)
        if operation.name in {"READ", "CLOSE"}:
            await asyncio.Future()
        return await real_request(self, operation, *args)

    monkeypatch.setattr(reader._SftpClient, "request", stalled_request)
    monkeypatch.setattr(reader, "_TIMEOUT", 0.5)
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await asyncio.wait_for(
            reader.read_configured_logs("SSH", settings, key, **policy(), **WINDOW), 2
        )
    assert requests[-1] == "READ"
    assert not sftp_subsystem[0].path.exists()


async def test_ssh_requires_ssh_executable_even_if_sftp_is_installed(reader, tmp_path, monkeypatch):
    """An installation with only sftp cannot start the OpenSSH subsystem transport."""
    standalone = tmp_path / "sftp"
    standalone.write_text("#!/bin/sh\nexit 0\n")
    standalone.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    settings = {
        "host": "ssh.example.test",
        "port": 2222,
        "username": "reader",
        "paths": ["/tmp/service.log"],
    }
    key = "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic-key\n-----END OPENSSH PRIVATE KEY-----"
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await reader.check_configured_log("SSH", settings, key, **policy())
