"""The CI transport boundary uses an isolated local HTTP service to simulate gate changes between two reads.

Verifying the client does not ignore a failure in the last downloaded JUnit; this protocol test does not replace
integrated acceptance with real service accounts, published suites, and the Agent.
"""

from concurrent.futures import ThreadPoolExecutor
import contextlib
import http.client
import http.server
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4
from xml.etree.ElementTree import fromstring, SubElement, tostring

import pytest

from srv.reports.services.ci_report import sanitized_junit

from scripts.veriq_ci import Client, _publish_junit

_TRIGGER_RUN_ID = str(uuid4())


def _ci_report(run_id, *outcomes):
    """Construct the safe summary the client consumes and an independent execution identity for each case.

    Providing a consistent comparison for status, summary, and final JUnit.
    """
    return {
        "run": {"id": run_id, "state": "FINISHED", "outcome": "PASSED"},
        "gatePassed": True,
        "cases": [
            {"id": str(uuid4()), "state": "FINISHED", "outcome": outcome} for outcome in outcomes
        ],
    }


def _assert_ci_result(tmp_path, status, report, xml, code, *, trigger=None, timeout=10):
    """Run the gate with an independent child process and real HTTP responses.

    Check the exit code, delivered file, and temporary-file cleanup each time.
    """

    class Handler(BaseHTTPRequestHandler):
        """Deliver independent terminal, summary, and final download responses to the real client through a loopback.

        Service so one response can be changed separately.
        """

        def log_message(self, format, *args):
            """Disable the temporary HTTP service's access log.

            Protocol assertions read the child process exit code and the complete report left on disk.
            """
            del format, args

        def handle_trigger(self):
            """Each trigger receipt returns the predetermined run identifier.

            The status and summary responses can then independently provide a wrong identifier.
            """
            if trigger is not None and not trigger(self):
                return
            self.send_response(200 if trigger is not None else 202)
            self.end_headers()
            self.wfile.write(json.dumps({"data": {"runId": _TRIGGER_RUN_ID}}).encode())

        def handle_read(self):
            """Provide the status, summary, and final XML specified by each test from the corresponding endpoint.

            Preserve raw bytes in protocol error scenarios.
            """
            self.send_response(200)
            self.end_headers()
            if self.path.endswith("/junit"):
                self.wfile.write(xml)
            else:
                data = report if self.path.endswith("/ci-report") else status
                self.wfile.write(json.dumps({"data": data}).encode())

        do_POST = handle_trigger
        do_GET = handle_read

    output = tmp_path / "junit.xml"
    output.write_bytes(b"previous report")
    with _status_listener(Handler) as server:
        process = subprocess.run(
            [
                sys.executable,
                "scripts/veriq_ci.py",
                "--server",
                f"http://127.0.0.1:{server.server_port}",
                "--workspace",
                str(uuid4()),
                "--plan",
                str(uuid4()),
                "--key",
                str(uuid4()),
                "--timeout",
                str(timeout),
                "--build-sha",
                "build-a",
                "--junit",
                str(output),
            ],
            env={**os.environ, "VERIQ_CI_TOKEN": "synthetic-protocol-token"},
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    assert process.returncode == code, process.stdout + process.stderr
    if code == 2:
        assert output.read_bytes() == b"previous report"
    else:
        assert tostring(fromstring(output.read_bytes())) == tostring(fromstring(xml))
    assert list(tmp_path.iterdir()) == [output]


@pytest.mark.parametrize(
    ("scenario", "attempts", "exit_code"),
    [("recover", 2, 0), ("all-disconnected", 3, 2), ("deadline", 1, 2)],
)
def test_ci_replays_trigger_closed_before_response_headers(tmp_path, scenario, attempts, exit_code):
    """Read the complete POST before closing the connection without sending a response."""
    requests = []

    def trigger(handler):
        requests.append(
            (
                handler.path,
                handler.headers["Authorization"],
                handler.headers["Idempotency-Key"],
                handler.rfile.read(int(handler.headers["Content-Length"])),
            )
        )
        if scenario == "deadline":
            time.sleep(1.2)
        return scenario == "recover" and len(requests) == 2

    report = _ci_report(_TRIGGER_RUN_ID, "PASSED")
    _assert_ci_result(
        tmp_path,
        report["run"],
        report,
        sanitized_junit(report),
        exit_code,
        trigger=trigger,
        timeout=1 if scenario == "deadline" else 10,
    )
    assert len(requests) == attempts
    path, bearer, key, body = requests[0]
    assert path.endswith("/trigger") and bearer == "Bearer synthetic-protocol-token"
    assert key and body == b'{"buildSha": "build-a"}'
    assert requests == [requests[0]] * attempts


@pytest.mark.parametrize(
    ("outcome", "cases", "gates", "code"),
    [
        ("PASSED", ["PASSED", "PASSED"], (True, True), 0),
        ("PASSED", ["PASSED"], (True, False), 1),
        ("PASSED", ["PASSED"], (False, True), 1),
        ("FAILED", ["PASSED", "FAILED"], (False, False), 1),
        ("SKIPPED", [], (False, False), 1),
    ],
)
def test_ci_publishes_final_junit_for_business_results(tmp_path, outcome, cases, gates, code):
    """Project different business results with the production JUnit generator.

    Terminal authorization may change over time, and case order does not affect identity checks.
    """
    summary_gate, final_gate = gates
    report = _ci_report(_TRIGGER_RUN_ID, *cases)
    report["run"]["outcome"] = outcome
    report["gatePassed"] = summary_gate
    suite = fromstring(sanitized_junit({**report, "gatePassed": final_gate}))
    suite[:] = list(reversed(suite))
    _assert_ci_result(tmp_path, report["run"], report, tostring(suite), code)


@pytest.mark.parametrize(
    ("part", "patch"),
    [
        ("status", {"id": str(uuid4())}),
        ("status", {"state": "UNKNOWN"}),
        ("run", {"id": str(uuid4())}),
        ("run", {"outcome": "CANCELLED"}),
        ("report", {"gatePassed": "false"}),
        ("report", {"cases": {"id": str(uuid4())}}),
        ("case", {"id": 123}),
        ("case", {"state": "RUNNING"}),
        ("case", {"outcome": "FAILED"}),
    ],
)
def test_ci_rejects_inconsistent_summary_fields(tmp_path, part, patch):
    """Change each protocol field consumed by the gate.

    Cross-run data, inconsistent results, and wrong types must never overwrite the existing report.
    """
    report = _ci_report(_TRIGGER_RUN_ID, "PASSED")
    xml = sanitized_junit(report)
    status = report["run"].copy()
    sections = {
        "status": status,
        "report": report,
        "run": report["run"],
        "case": report["cases"][0],
    }
    sections[part].update(patch)
    _assert_ci_result(tmp_path, status, report, xml, 2)


def test_ci_rejects_duplicate_summary_case(tmp_path):
    """When the summary and JUnit repeat the same case UUID in different case.

    Two sets with identical size still do not constitute valid evidence.
    """
    report = _ci_report(_TRIGGER_RUN_ID, "PASSED", "PASSED")
    report["cases"][1]["id"] = report["cases"][0]["id"].upper()
    _assert_ci_result(tmp_path, report["run"], report, sanitized_junit(report), 2)


@pytest.mark.parametrize(
    "change",
    [
        pytest.param(lambda s: s.set("id", str(uuid4())), id="other-run"),
        pytest.param(lambda s: s[0].set("name", str(uuid4())), id="other-case"),
        pytest.param(lambda s: s[0].set("name", s[1].get("name")), id="duplicate-case"),
        pytest.param(lambda s: s.set("failures", "1"), id="false-failure-count"),
        pytest.param(lambda s: s[0].set("name", "veriq-run-gate"), id="false-gate-case"),
        pytest.param(lambda s: SubElement(s[0], "skipped"), id="skipped-child"),
    ],
)
def test_ci_rejects_inconsistent_junit(tmp_path, change):
    """Even with a correct case count, check each identity and execution result.

    A malformed or inconsistent gate report keeps the original file.
    """
    report = _ci_report(_TRIGGER_RUN_ID, "PASSED", "PASSED")
    suite = fromstring(sanitized_junit(report))
    change(suite)
    _assert_ci_result(tmp_path, report["run"], report, tostring(suite), 2)


@pytest.mark.parametrize(
    "xml", [b"<testsuite", b'<?xml version="1.0" encoding="unknown"?><testsuite/>']
)
def test_ci_rejects_unreadable_junit(tmp_path, xml):
    """Downloaded bytes must parse as valid XML before publication.

    An encoding or markup error must preserve the old artifact unchanged.
    """
    report = _ci_report(_TRIGGER_RUN_ID, "PASSED")
    _assert_ci_result(tmp_path, report["run"], report, xml, 2)


def test_concurrent_junit_publications_use_independent_temporary_files(tmp_path, monkeypatch):
    """Synchronize the writers after both downloads are staged but unpublished.

    Check independent file identities and that the final artifact comes entirely from one write.
    """
    output = tmp_path / "shared.xml"
    barrier = threading.Barrier(2, timeout=5)
    sources = []
    replace = os.replace

    def publish_together(source, destination):
        """Wait until the other publisher has also prepared a complete file in the same directory before replacing.

        Stably reproducing the race caused by a shared temporary path.
        """
        sources.append(source)
        barrier.wait()
        replace(source, destination)

    monkeypatch.setattr(os, "replace", publish_together)
    reports = [sanitized_junit(_ci_report(str(uuid4()), "PASSED")) for _ in range(2)]
    client = Client("https://localhost", "test", time.monotonic() + 10)
    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = [pool.submit(_publish_junit, client, output, fromstring(xml)) for xml in reports]
        for future in writes:
            future.result()
    assert len(set(sources)) == 2
    assert output.read_bytes() in reports
    assert list(tmp_path.iterdir()) == [output]


@pytest.mark.parametrize(
    "scenario", ["fast", "cumulative", "trickle", "status-trickle", "report-trickle", "retry"]
)
def test_ci_absolute_deadline_covers_terminal_download_and_trigger_retries(tmp_path, scenario):
    """The real CLI child process must share one total budget across trigger retries, terminal reads.

    Report download; continuous small chunks cannot turn a socket idle timeout into an indefinite extension; a fast
    valid result still passes, while a timeout is non-zero and performs a separately bounded cancellation only for the
    known run.
    """
    run_id = str(uuid4())
    report = _ci_report(run_id, "PASSED")
    stopped = threading.Event()
    trigger_keys = []
    trigger_times = []
    cancellation_times = []

    class Handler(BaseHTTPRequestHandler):
        """The local protocol service delays multiple successful responses or continuously sends small body chunks per.

        Scenario, precisely exposing the difference between total time and a single idle timeout; all secrets and run
        identifiers are isolated test data, not written to the platform database or substituted for real execution
        acceptance.
        """

        def log_message(self, format, *args):
            """The temporary HTTP service outputs no access log or path.

            Storing received operations only in test memory for assertions; the actual CLI's standard output and errors
            are still captured in failure messages, avoiding silent exception handling that masks product failure.
            """
            return

        def respond(self, data, status=200, trickle=False):
            """Controllable delay occurs in the service response phase.

            With body chunks spaced under one second to avoid triggering a normal idle timeout; a broken pipe is allowed
            when the client closes the connection at the total deadline, which is exactly the normal termination this
            test observes, not a service implementation error.
            """
            if scenario == "cumulative" and not self.path.endswith("/cancel"):
                stopped.wait(0.4)
            payload = data if isinstance(data, bytes) else json.dumps({"data": data}).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                if trickle:
                    for byte in payload:
                        if stopped.wait(0.05):
                            break
                        self.wfile.write(bytes([byte]))
                        self.wfile.flush()
                else:
                    self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                return

        def do_POST(self):
            """Trigger retries record the original idempotency key and return a retryable error the first time.

            The second time continues sending the body to verify the remaining budget does not reset; cancellation uses
            an independent immediate response, so measurement is not confused by the test service's own cancellation
            delay.
            """
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path.endswith("/cancel"):
                cancellation_times.append(time.monotonic())
                self.respond({})
                return
            trigger_keys.append(self.headers.get("Idempotency-Key"))
            trigger_times.append(time.monotonic())
            if scenario == "retry" and len(trigger_keys) == 1:
                stopped.wait(0.65)
                self.respond({}, 503)
                return
            self.respond(
                {"runId": run_id, "decision": "ENQUEUED"},
                202,
                trickle=scenario == "retry",
            )

        def do_GET(self):
            """Terminal, summary, and JUnit all return semantically consistent real protocol shapes.

            Failure comes only from deadline control rather than an invalid response; a slow download keeps producing
            bytes at very short intervals, so a socket read timeout alone cannot end this scenario in time.
            """
            if self.path.endswith("/junit"):
                self.respond(
                    sanitized_junit(report),
                    trickle=scenario == "trickle",
                )
            elif self.path.endswith("/ci-report"):
                self.respond(
                    report,
                    trickle=scenario == "report-trickle",
                )
            else:
                self.respond(
                    report["run"],
                    trickle=scenario == "status-trickle",
                )

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        process = subprocess.run(
            [
                sys.executable,
                "scripts/veriq_ci.py",
                "--server",
                f"http://127.0.0.1:{server.server_port}",
                "--workspace",
                str(uuid4()),
                "--plan",
                str(uuid4()),
                "--key",
                "same-deadline-key",
                "--timeout",
                "1",
                "--junit",
                str(tmp_path / "deadline.xml"),
            ],
            env={**os.environ, "VERIQ_CI_TOKEN": "synthetic-deadline-token"},
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        finished_at = time.monotonic()
        assert process.returncode == (0 if scenario == "fast" else 2), (
            process.stdout + process.stderr
        )
        assert trigger_times
        expects_cancellation = scenario in {
            "cumulative",
            "trickle",
            "status-trickle",
            "report-trickle",
        }
        assert len(cancellation_times) == int(expects_cancellation)
        # Measure the business phase between trigger and cancellation using actual HTTP requests. Child-process
        # startup and cancellation settlement remain bounded by the outer limit.
        deadline_observed_at = cancellation_times[0] if expects_cancellation else finished_at
        elapsed = deadline_observed_at - trigger_times[0]
        assert elapsed < 2, (scenario, elapsed, process.stdout, process.stderr)
        if scenario != "fast":
            assert "gate passed" not in process.stdout
            assert not (tmp_path / "deadline.xml").exists()
        if scenario == "retry":
            assert trigger_keys == ["same-deadline-key", "same-deadline-key"]
    finally:
        stopped.set()
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)


@contextlib.contextmanager
def _status_listener(handler):
    """Handle requests one by one on an independent loopback port, and wait for the service thread to finish on exit.

    Later assertions observe the drained request records.
    """
    with http.server.HTTPServer(("127.0.0.1", 0), handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join(timeout=2)
            assert not worker.is_alive()


@pytest.mark.parametrize(
    ("status", "attempts"),
    [(301, 1), (302, 1), (303, 1), (307, 1), (308, 1), (401, 1), (403, 1), (503, 3)],
)
def test_ci_retains_trigger_request_across_http_status_retries(tmp_path, status, attempts):
    """Have the real script trigger a plan against the loopback service, reject redirects and client errors outright.

    Retry server errors with the same body and idempotency key.
    """
    trigger_requests = []
    redirect_requests = []

    class Handler(http.server.BaseHTTPRequestHandler):
        """Two origins share one response handler, recording trigger bodies and redirect accesses separately.

        The target port also accepts an independent positive probe.
        """

        def log_message(self, format, *args):
            """Access records are stored in test lists for assertions.

            Disabling the default log avoids printing temporary origin addresses and the fixture's full request paths.
            """
            # The log callback's format and arguments are only for default output; protocol assertions read the saved
            # request facts, so these arguments are not used here.
            del format, args

        def _respond(self):
            """For a trigger request, save raw bytes and headers and return the specified status.

            The other origin records GET and POST requests received at the target.
            """
            if self.server is redirect:
                redirect_requests.append((self.command, self.path))
                self.send_response(204)
            else:
                trigger_requests.append(
                    (
                        self.command,
                        self.path,
                        self.headers.get("Idempotency-Key"),
                        self.rfile.read(int(self.headers.get("Content-Length", "0"))),
                    )
                )
                self.send_response(status)
                if status < 400:
                    self.send_header(
                        "Location", f"http://127.0.0.1:{redirect.server_port}/redirect"
                    )
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = _respond
        do_POST = _respond

    workspace, plan, key = (str(uuid4()) for _ in range(3))
    token = "synthetic-http-status-token"
    with _status_listener(Handler) as redirect, _status_listener(Handler) as trigger:
        target = http.client.HTTPConnection("127.0.0.1", redirect.server_port, timeout=2)
        try:
            target.request("GET", "/positive")
            with target.getresponse() as response:
                assert response.status == 204
        finally:
            target.close()
        process = subprocess.run(
            [
                sys.executable,
                "scripts/veriq_ci.py",
                "--server",
                f"http://127.0.0.1:{trigger.server_port}",
                "--workspace",
                workspace,
                "--plan",
                plan,
                "--key",
                key,
                "--build-sha",
                "f" * 40,
                "--junit",
                str(tmp_path / "rejected.xml"),
            ],
            env={**os.environ, "VERIQ_CI_TOKEN": token, "no_proxy": "127.0.0.1"},
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )

    assert redirect_requests == [("GET", "/positive")]
    assert process.returncode == 2
    assert token not in process.stderr
    assert process.stderr == f"VeriQ HTTP request failed ({status}); gate failed\n"
    assert not (tmp_path / "rejected.xml").exists()
    assert (
        trigger_requests
        == [
            (
                "POST",
                f"/api/v1/workspaces/{workspace}/execution-plans/{plan}/trigger",
                key,
                b'{"buildSha": "' + b"f" * 40 + b'"}',
            )
        ]
        * attempts
    )


def test_ci_retries_reset_before_response_headers(monkeypatch):
    """A TCP reset during getresponse must replay the original POST under one key."""
    from scripts import veriq_ci

    calls = []

    def record(_connection, method, path, body, headers, **_kwargs):
        calls.append((method, path, body, headers.get("Idempotency-Key")))

    def reset(_connection):
        raise ConnectionResetError

    monkeypatch.setenv("VERIQ_CI_TOKEN", "synthetic-token")
    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setattr(http.client.HTTPConnection, "request", record)
    monkeypatch.setattr(http.client.HTTPConnection, "getresponse", reset)
    assert (
        veriq_ci.main(
            [
                "--server",
                "http://127.0.0.1",
                "--workspace",
                _TRIGGER_RUN_ID,
                "--plan",
                _TRIGGER_RUN_ID,
                "--key",
                "same-key",
            ]
        )
        == 2
    )
    assert len(calls) == 3 and calls[0] == calls[1] == calls[2]
    assert calls[0][-1] == "same-key"
