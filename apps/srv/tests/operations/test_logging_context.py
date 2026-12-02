"""核对并发请求的链路隔离、下游跨度继承和响应头，并验证依赖日志及异常响应不会泄漏敏感请求内容。"""

import asyncio
from io import StringIO
import logging
import os
import re
import subprocess
import sys

import httpx
from tornado.netutil import bind_sockets

from control_fixture import listen_control
from veriq_server.db import Database
from veriq_server.log import LogFormatter, NOTICE, log
from veriq_server.logging_context import child_span, current_trace, trace_headers, use_trace
from veriq_server.settings import Settings


async def test_request_lifecycle(monkeypatch, tmp_path):
    """在真实 Django 回环入口交错完成两个请求并核对日志、响应头及异常脱敏。"""
    sockets = bind_sockets(0, "127.0.0.1")
    origin = f"http://127.0.0.1:{sockets[0].getsockname()[1]}"
    settings = Settings(
        database_url="mysql+asyncmy://synthetic:synthetic@127.0.0.1:1/veriq_test",
        public_url=origin,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        audit_spool_directory=str(tmp_path / "audit-spool"),
    )
    db = Database(settings)
    ready = asyncio.Barrier(2)
    output = StringIO()
    sink = logging.StreamHandler(output)
    sink.setFormatter(LogFormatter())
    logger = logging.getLogger("veriq")
    previous = logger.level
    logger.setLevel(NOTICE)
    logger.addHandler(sink)
    trace, span = "a" * 32, "b" * 16
    try:
        async with listen_control(settings, db, sockets):
            from veriq_server.health_drf import Liveness
            from veriq_server.native_control import native_state

            liveness = Liveness.get

            def probe(view, request):
                response = liveness(view, request)
                fail = "fail" in request.query_params

                async def finish():
                    await asyncio.wait_for(ready.wait(), timeout=10)
                    log("_undef", "probe.running")
                    if fail:
                        raise RuntimeError("private@example.test")

                native_state(request).after_commit = finish
                return response

            monkeypatch.setattr(Liveness, "get", probe)
            async with httpx.AsyncClient(base_url=origin, trust_env=False, timeout=20) as client:
                ok, error = await asyncio.gather(
                    client.get(
                        "/health/live", headers={"X-Trace-Id": trace.upper(), "X-Cspanid": span}
                    ),
                    client.get(
                        "/health/live?fail=private-input",
                        headers={"X-Trace-Id": "0" * 32, "X-Cspanid": "bad"},
                    ),
                )
    finally:
        logger.removeHandler(sink)
        logger.setLevel(previous)
        await db.close()
    assert ok.status_code == 200
    assert error.status_code == 500 and error.json()["code"] == "INTERNAL_ERROR"
    assert "private" not in error.text
    assert ok.headers["X-Trace-Id"] == trace
    assert ok.headers["X-Cspanid"] == span
    assert re.fullmatch("[0-9a-f]{32}", error.headers["X-Trace-Id"])
    assert error.headers["X-Trace-Id"] != "0" * 32
    lines = output.getvalue().splitlines()
    for response in (ok, error):
        local_trace = response.headers["X-Trace-Id"]
        local_span = response.headers["X-Cspanid"]
        request_id = response.headers["X-Request-Id"]
        records = [line for line in lines if f"||traceid={local_trace}" in line]
        assert sum("_com_request_in||" in line for line in records) == 1
        assert sum("_com_request_out||" in line for line in records) == 1
        assert sum("probe.running" in line for line in records) == 1
        assert all(f"||spanid={local_span}" in line for line in records)
        assert all(f"||request_id={request_id}" in line for line in records)
        assert f"||errno={response.status_code}" in records[-1]
    assert "private" not in output.getvalue()
    assert current_trace() is None


def test_trace_scope():
    parent = child_span()
    with use_trace(parent):
        child = child_span()
        assert current_trace() is parent
        assert child.trace_id == parent.trace_id
        assert child.span_id != parent.span_id
        assert trace_headers(child) == {"x-trace-id": child.trace_id, "x-cspanid": child.span_id}
        with use_trace(child):
            assert current_trace() is child
        assert current_trace() is parent
    assert current_trace() is None


def test_untrusted_dependency_diagnostics():
    formatter = LogFormatter()
    record = logging.LogRecord(
        "sqlalchemy.engine",
        logging.ERROR,
        "/deps/base.py",
        4,
        "private=%s",
        ("private-input",),
        None,
    )
    rendered = formatter.format(record)
    assert "_undef||" in rendered
    assert "base.py:4" in rendered
    assert "sqlalchemy.engine" in rendered
    assert "private" not in rendered


def test_safe_dependency_message_without_trace():
    record = logging.LogRecord(
        "dependency.scheduler",
        logging.WARNING,
        "/deps/base.py",
        8,
        "draining %s workers",
        (3,),
        None,
    )
    rendered = LogFormatter().format(record)
    assert "source=dependency.scheduler" in rendered
    assert "_msg=draining 3 workers" in rendered
    assert "||traceid=" not in rendered
    assert "||spanid=" not in rendered


def test_dependency_event_retains_only_approved_extra():
    record = logging.LogRecord(
        "dependency.scheduler", logging.WARNING, "/deps/base.py", 8, "finished", (), None
    )
    record.event = "dependency.job_finished"
    record.private_note = "private-input"
    formatter = LogFormatter()
    assert "||event=dependency.job_finished" in formatter.format(record)
    assert "private-input" not in formatter.format(record)
    record.event = "untrusted text"
    assert "||event=" not in formatter.format(record)


def test_configure_logging_uses_single_safe_stderr_sink():
    script = """
import logging
from veriq_server.log import configure_logging, log

dependency = logging.getLogger("httpcore.wire")
dependency.addHandler(logging.StreamHandler())
dependency.propagate = False
configure_logging()
log("_undef", "probe.notice")
dependency.warning("private-wire-input")
log("_undef", "probe.warning", level=logging.WARNING)
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        env={**os.environ, "LOG_LEVEL": "WARNING"},
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout == ""
    assert "probe.notice" not in result.stderr
    assert "private-wire-input" not in result.stderr
    assert result.stderr.count("httpcore.wire") == 1
    assert result.stderr.count("probe.warning") == 1
    assert len(result.stderr.splitlines()) == 2


def test_dependency_info_uses_notice_and_existing_handler_is_removed():
    script = """
import logging
from veriq_server.log import configure_logging

dependency = logging.getLogger("partner_package.worker")
dependency.addHandler(logging.StreamHandler())
dependency.propagate = False
configure_logging()
dependency.info("Queue received")
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        env={**os.environ, "LOG_LEVEL": "NOTICE"},
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout == ""
    assert result.stderr.startswith("[NOTICE]")
    assert result.stderr.count("Queue received") == 1
    assert "||source=partner_package.worker||" in result.stderr
    assert len(result.stderr.splitlines()) == 1
