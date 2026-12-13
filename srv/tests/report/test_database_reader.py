"""Exercise admission, projection and output boundaries of the production database readers."""

from types import SimpleNamespace

import pytest

from srv.quality import database_reader as reader
from srv.quality import database_worker as worker

OBJECT = {
    "name": "orders",
    "key": "run_id",
    "fields": ["state", "secret"],
    "maskedFields": ["secret"],
    "tenantField": "tenant",
    "tenantValue": "tenant-a",
}
FIELDS = ["state", "secret"]


def config(engine):
    return {
        "engine": engine,
        "database": "qa",
        "host": "db.example.test",
        "port": 1234,
        "username": "reader",
        "objects": [OBJECT],
    }


def settings(engine):
    return SimpleNamespace(
        quality_evidence_database_targets=[f"{engine}://db.example.test:1234/qa"],
        quality_database_ca_bundle=None,
    )


@pytest.mark.parametrize(
    "change",
    [
        {"host": "db.example.test,other"},
        {"engine": "MONGODB"},
        {"port": 3306},
        {"database": "other"},
        {"database": "qa?option=1"},
        {"schema": "other"},
    ],
)
def test_destination_enforces_exact_installation_scope(change):
    with pytest.raises(ValueError):
        reader.validate_database_destination(settings("MYSQL"), config("MYSQL") | change)


@pytest.mark.parametrize("engine", ["MYSQL", "POSTGRESQL", "ORACLE"])
def test_sql_projects_mask_in_database_and_binds_both_predicates(engine):
    query, values = worker.sql_query(config(engine), OBJECT, "lookup-value", FIELDS)
    assert query.startswith("SELECT ")
    assert "secret" not in query
    assert "[REDACTED]" in query
    assert "lookup-value" not in query and "tenant-a" not in query
    assert "lookup-value" in values and "tenant-a" in values
    assert "run_id" in query and "tenant" in query


def test_mongo_binds_both_predicates_and_never_fetches_masked_field():
    pipeline = worker.mongo_pipeline(OBJECT, "lookup-value", FIELDS)
    assert pipeline[0] == {"$match": {"$and": [{"run_id": "lookup-value"}, {"tenant": "tenant-a"}]}}
    assert pipeline[-1]["$project"]["secret"] == {"$literal": "[REDACTED]"}
    assert pipeline[-1]["$project"]["_id"] == 0
    assert "$secret" not in repr(pipeline)


async def test_invalid_projection_rejected_before_opening_driver():
    with pytest.raises(ValueError, match="projection"):
        await reader.read_database_evidence(
            settings("MYSQL"), config("MYSQL"), "password", "orders", "key", ["unapproved"]
        )


def test_result_caps_utf8_row_count_and_credentials():
    assert worker.bounded_rows([{"x": "a synthetic-password b"}], ["synthetic-password"]) == {
        "rows": [{"x": "a [REDACTED] b"}],
        "truncated": False,
        "redacted": True,
    }
    small = worker.bounded_rows([{"x": "測" * 1500}], ["unrelated"])
    assert small["truncated"] and len(small["rows"][0]["x"]) <= worker.CELL_CHARS
    many = worker.bounded_rows([{"x": "v"}] * (worker.ROW_LIMIT + 1), ["unrelated"])
    assert many["truncated"] and len(many["rows"]) == worker.ROW_LIMIT


@pytest.mark.parametrize(
    "address,expect_connect_packet", [("127.0.0.1", True), ("127.0.0.2", False)]
)
async def test_oracle_driver_verifies_ip_san_before_sending_connect_packet(
    tmp_path, address, expect_connect_packet
):
    import asyncio
    from contextlib import suppress
    from datetime import UTC, datetime, timedelta
    from ipaddress import ip_address
    import ssl

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "oracle-fixture")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip_address(address))]), False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
        .sign(key, hashes.SHA256())
    )
    certfile, keyfile = tmp_path / "fixture.pem", tmp_path / "fixture.key"
    certfile.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    keyfile.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certfile, keyfile)
    packets = []

    async def receive(stream, writer):
        with suppress(ConnectionError):
            packets.append(await stream.read(8))
        writer.close()
        with suppress(ConnectionError):
            await writer.wait_closed()

    async with await asyncio.start_server(receive, "127.0.0.1", 0, ssl=context) as listener:
        port = listener.sockets[0].getsockname()[1]
        cfg = config("ORACLE") | {"host": "127.0.0.1", "port": port}
        policy = SimpleNamespace(
            quality_evidence_database_targets=[f"ORACLE://127.0.0.1:{port}/qa"],
            quality_database_ca_bundle=str(certfile),
        )
        with pytest.raises(reader.DatabaseEvidenceError):
            await reader.check_database_connection(policy, cfg, "fixture-password")
    assert any(packets) is expect_connect_packet


def test_budget_counts_multibyte_result_and_json_escaping():
    import json

    row = {"observation": "測" * worker.CELL_CHARS, "control": "\n" * worker.CELL_CHARS}
    result = worker.bounded_rows([row] * worker.ROW_LIMIT, ["fixture-credential"])
    assert result["truncated"] and 0 < len(result["rows"]) < worker.ROW_LIMIT
    assert len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode()) <= 32768


def test_oracle_redirect_guard_denies_a_second_socket(monkeypatch):
    import socket
    import sys

    hooks = []
    monkeypatch.setattr(sys, "addaudithook", hooks.append)
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda *a, **kw: [(None, None, None, None, ("127.0.0.1", 2484))]
    )
    worker._oracle_single_socket("db.example.test", 2484)
    (hook,) = hooks
    with pytest.raises(PermissionError):
        hook("socket.getaddrinfo", ("other.example.test", 2484))
    with pytest.raises(PermissionError):
        hook("socket.connect", (None, ("127.0.0.2", 2484)))
    hook("socket.connect", (None, ("127.0.0.1", 2484)))
    with pytest.raises(PermissionError):
        hook("socket.connect", (None, ("127.0.0.1", 2484)))


@pytest.mark.parametrize("engine", ["MYSQL", "POSTGRESQL", "ORACLE", "MONGODB"])
async def test_live_database_evidence(engine):
    """Use only explicitly supplied isolated TLS fixtures with the documented orders sample."""
    import json
    import os
    from pathlib import Path

    path = os.environ.get("VERIQ_TEST_EVIDENCE_DATABASES")
    if not path:
        pytest.skip("Set VERIQ_TEST_EVIDENCE_DATABASES to the isolated fixture manifest")
    spec = json.loads(Path(path).read_text(encoding="utf-8")).get(engine)
    if spec is None:
        pytest.skip(f"No {engine} test instance in the fixture manifest")
    cfg = config(engine) | spec["connection"]
    authority = f"[{cfg['host']}]" if ":" in cfg["host"] else cfg["host"]
    policy = SimpleNamespace(
        quality_evidence_database_targets=[
            f"{engine}://{authority}:{cfg['port']}/{cfg['database']}"
        ],
        quality_database_ca_bundle=spec["ca"],
    )
    password = spec["password"]
    assert await reader.check_database_connection(policy, cfg, password) == {"status": "OK"}
    assert await reader.read_database_evidence(policy, cfg, password, "orders", "k", FIELDS) == {
        "rows": [{"state": "allowed", "secret": "[REDACTED]"}],
        "truncated": False,
        "redacted": False,
    }
    empty = await reader.read_database_evidence(policy, cfg, password, "orders", "missing", FIELDS)
    assert empty == {"rows": [], "truncated": False, "redacted": False}
    with pytest.raises(reader.DatabaseEvidenceError):
        await reader.check_database_connection(policy, cfg, password + "-invalid")


async def test_cancelled_query_reaps_worker_and_releases_capacity(monkeypatch, tmp_path):
    import asyncio
    import os
    from threading import BoundedSemaphore

    slots = BoundedSemaphore(1)
    monkeypatch.setattr(reader, "_SLOTS", slots)
    marker = tmp_path / "started"
    script = tmp_path / "worker.py"
    script.write_text(
        "import json, os, pathlib, sys, time\njson.load(sys.stdin)\n"
        f"pathlib.Path({str(marker)!r}).write_text(str(os.getpid()))\ntime.sleep(30)\n"
    )
    monkeypatch.setattr(reader, "_WORKER", script)
    task = asyncio.create_task(
        reader.check_database_connection(settings("POSTGRESQL"), config("POSTGRESQL"), "fixture")
    )
    async with asyncio.timeout(5):
        while not marker.exists():
            await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    with pytest.raises(ProcessLookupError):
        os.kill(int(marker.read_text()), 0)
    assert slots.acquire(blocking=False)
    slots.release()
