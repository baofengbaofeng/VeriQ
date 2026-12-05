"""Verify exact log source admission, bounded retrieval and safe event projection."""

from datetime import UTC, datetime
from pathlib import Path
import json
import os

import httpx
from pydantic import ValidationError
import pytest

from fake_upstream import json_response, listen_upstream
from srv.config.settings import Settings, load_settings
from srv.quality.system_log_sources import SystemLogEvent, SystemLogSourceError, fetch_system_logs


RUN = "11111111-1111-4111-8111-111111111111"
OTHER_RUN = "22222222-2222-4222-8222-222222222222"
START = datetime(2026, 12, 4, 10, tzinfo=UTC)
END = datetime(2026, 12, 4, 11)


def settings(sources, *, environment="production"):
    return Settings(
        database_url="mysql://synthetic:synthetic@127.0.0.1:1/veriq_test",
        public_url="https://veriq.example",
        master_key="1" * 64,
        signing_key="2" * 64,
        environment=environment,
        quality_log_sources=sources,
    )


def row(message, *, run=RUN, instant="2026-12-04T10:01:00Z"):
    return {
        "veriqRunId": run,
        "timestamp": instant,
        "level": "ERROR",
        "service": "scheduler",
        "message": message,
        "privatePayload": {"secret": "hidden-structured-value"},
    }


def write_rows(path, rows):
    path.write_bytes(b"".join(json.dumps(item).encode() + b"\n" for item in rows))


async def test_local_logs_require_exact_run_and_offset_timestamp_and_project_safe_fields(tmp_path):
    path = tmp_path.resolve() / "service.jsonl"
    write_rows(
        path,
        [
            row("wrong run", run=OTHER_RUN),
            row("old", instant="2026-12-04T09:59:59.999999Z"),
            row("future", instant="2026-12-04T11:00:00.000001Z"),
            row("unqualified", instant="2026-12-04T10:00:00"),
            row("not text") | {"message": {"raw": "hidden-unstructured-value"}},
            row("ambiguous run") | {"labels": {"veriq_run_id": OTHER_RUN}},
            row("failed password=sample-password"),
            {
                "labels": {"veriq_run_id": RUN},
                "@timestamp": "2026-12-04T19:00:00+08:00",
                "log": {"level": "warn"},
                "service": {"name": "api"},
                "message": "authorization: Bearer sample-token",
            },
        ],
    )
    cfg = settings({"local": {"kind": "LOCAL", "address": str(path)}})
    events = await fetch_system_logs(cfg, "local", RUN, START, END)
    assert events == [
        SystemLogEvent(datetime(2026, 12, 4, 10, 1), "ERROR", "scheduler", "failed password=***"),
        SystemLogEvent(datetime(2026, 12, 4, 11), "WARN", "api", "authorization: ***"),
    ]


async def test_local_tail_bounds_rows_and_ignores_invalid_suffix(tmp_path):
    path = tmp_path.resolve() / "service.jsonl"
    write_rows(path, [row("before tail")])
    with path.open("ab") as stream:
        stream.write(b"x" * (2 * 1024 * 1024) + b"\n")
        for index in range(300):
            stream.write(json.dumps(row(f"line {index}")).encode() + b"\n")
        stream.write(json.dumps(row("y" * 32_768)).encode() + b"\n")
        stream.write(b'{"incomplete"')
    cfg = settings({"local": {"kind": "LOCAL", "address": str(path)}})
    events = await fetch_system_logs(cfg, "local", RUN, START, END)
    assert len(events) == 250
    assert not {event.message for event in events} & {"before tail", "line 0"}
    assert max(len(event.message) for event in events) <= 4096
    assert "line 299" in {event.message for event in events}


@pytest.mark.parametrize("entry", ["link", "parent_link", "fifo"])
async def test_local_open_refuses_symlinks_and_special_files(tmp_path, entry):
    path = tmp_path.resolve() / "current"
    path.mkdir()
    file = path / "service.jsonl"
    write_rows(file, [row("should never be read")])
    alias = tmp_path.resolve() / "alias"
    if entry == "link":
        alias.symlink_to(file)
    elif entry == "parent_link":
        alias.symlink_to(path, target_is_directory=True)
        alias /= file.name
    else:
        os.mkfifo(alias)
    cfg = settings({"local": {"kind": "LOCAL", "address": str(alias)}})
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
        await fetch_system_logs(cfg, "local", RUN, START, END)


async def test_log_read_rejects_unknown_source_and_inverted_window(tmp_path):
    cfg = settings(
        {"local": {"kind": "LOCAL", "address": str(tmp_path.resolve() / "unused.jsonl")}}
    )
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNKNOWN"):
        await fetch_system_logs(cfg, "unconfigured", RUN, START, END)
    with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_INVALID_WINDOW"):
        await fetch_system_logs(cfg, "local", RUN, END, START)


def test_settings_admit_only_exact_source_addresses_and_mask_api_keys(tmp_path, monkeypatch):
    for descriptor in (
        {"kind": "LOCAL", "address": "relative.jsonl"},
        {"kind": "LOCAL", "address": "/var/../etc/service.jsonl"},
        {"kind": "LOCAL", "address": "/var/log/service.jsonl", "api_key": "unused-material"},
        {"kind": "ELK", "address": "https://example.com/*/_search"},
        {"kind": "ELK", "address": "https://example.com/_search"},
        {"kind": "ELK", "address": "https://example.com/logs%2Fsomething/_search"},
        {"kind": "ELK", "address": "https://person@example.com/logs/_search"},
        {"kind": "ELK", "address": "https://example.com/logs/_search?pretty=true"},
        {"kind": "ELK", "address": "http://127.0.0.1/logs/_search"},
    ):
        with pytest.raises(ValidationError):
            settings({"source": descriptor})
    with pytest.raises(ValidationError):
        settings(
            {"source": {"kind": "ELK", "address": "http://localhost/logs/_search"}},
            environment="development",
        )
    config_file = Path(tmp_path) / "settings.json"
    original = settings({}).model_dump()
    for name in ("database_url", "master_key", "signing_key"):
        original[name] = original[name].get_secret_value()
    config_file.write_text(json.dumps(original))
    monkeypatch.setenv(
        "VERIQ_QUALITY_LOG_SOURCES",
        json.dumps(
            {
                "elk": {
                    "kind": "ELK",
                    "address": "https://example.com/logs/_search",
                    "api_key": "synthetic-elk-key",
                }
            }
        ),
    )
    loaded = load_settings(config_file)
    assert "synthetic-elk-key" not in repr(loaded)
    assert loaded.quality_log_sources["elk"].api_key.get_secret_value() == "synthetic-elk-key"


async def test_elk_requests_only_configured_index_and_revalidates_response_rows():
    requests = []

    async def handle(request):
        requests.append(request)
        return json_response(
            {
                "hits": {
                    "hits": [
                        {"_source": row("ELK result synthetic-elk-key")},
                        {"_source": row("wrong run", run=OTHER_RUN)},
                        {"_source": row("too late", instant="2026-12-05T10:01:00Z")},
                    ]
                }
            }
        )

    async with listen_upstream(handle) as origin:
        cfg = settings(
            {
                "elk": {
                    "kind": "ELK",
                    "address": origin + "/veriq-test/_search",
                    "api_key": "synthetic-elk-key",
                }
            },
            environment="development",
        )
        result = await fetch_system_logs(cfg, "elk", RUN, START, END)
    assert result == [
        SystemLogEvent(datetime(2026, 12, 4, 10, 1), "ERROR", "scheduler", "ELK result [REDACTED]")
    ]
    assert len(requests) == 1
    request = requests[0]
    assert (request.method, request.url.raw_path) == ("POST", b"/veriq-test/_search")
    assert request.headers["authorization"] == "ApiKey synthetic-elk-key"
    body = json.loads(request.content)
    assert body["size"] == 250 and body["track_total_hits"] is False
    match, time = body["query"]["bool"]["filter"]
    assert {"term": {"veriqRunId": RUN}} in match["bool"]["should"]
    assert {"term": {"labels.veriq_run_id": RUN}} in match["bool"]["should"]
    assert {
        "range": {
            "@timestamp": {
                "gte": "2026-12-04T10:00:00.000000Z",
                "lte": "2026-12-04T11:00:00.000000Z",
            }
        }
    } in time["bool"]["should"]


@pytest.mark.parametrize("response", ["redirect", "too_large", "partial", "compressed"])
async def test_elk_rejects_redirect_and_unbounded_or_partial_results(response):
    paths = []

    async def handle(request):
        paths.append(request.url.path)
        match response:
            case "redirect":
                return httpx.Response(307, headers={"location": "/another-index/_search"})
            case "too_large":
                return httpx.Response(200, content=b" " * (2 * 1024 * 1024 + 1))
            case "partial":
                return json_response({"timed_out": True, "hits": {"hits": []}})
            case "compressed":
                return httpx.Response(200, headers={"content-encoding": "gzip"}, content=b"")
        raise AssertionError()

    async with listen_upstream(handle) as origin:
        cfg = settings(
            {"elk": {"kind": "ELK", "address": origin + "/veriq-test/_search"}},
            environment="development",
        )
        with pytest.raises(SystemLogSourceError, match="SYSTEM_LOG_SOURCE_UNAVAILABLE"):
            await fetch_system_logs(cfg, "elk", RUN, START, END)
    assert paths == ["/veriq-test/_search"]
