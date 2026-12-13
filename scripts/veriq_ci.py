"""
Trigger one fixed plan with a restricted execution token and poll authoritative results using only environment secrets.

The script uses standard HTTP clients and server-safe JUnit, does not parse business evidence, and does not treat an
HTTP accepted status as a gate pass.
"""

import argparse
from collections.abc import Sequence
import http.client
import json
import os
from pathlib import Path
from queue import Empty, Queue
import sys
from tempfile import NamedTemporaryFile
from threading import Thread
import time
from typing import IO, Literal, overload
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from uuid import UUID
from xml.etree.ElementTree import Element, fromstring, ParseError, tostring


class NoRedirect(HTTPRedirectHandler):
    """
    Disable automatic redirect following so a restricted token cannot be forwarded to another origin.

    CI accesses only the explicit service origin configured by the operator, and a redirect is a configuration error
    that exits non-zero without carrying credentials to a new location.
    """

    # urllib dispatches this callback with six positional arguments.
    # pylint: disable-next=too-many-arguments,too-many-positional-arguments
    def redirect_request(
        self,
        req: Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: http.client.HTTPMessage,
        newurl: str,
    ) -> None:
        """
        Reject every redirect so the standard HTTP stack raises a controlled error instead of forwarding Authorization.

        Error handling prints only status codes, never request headers, response bodies, or service URLs that may
        contain sensitive material.
        """
        # Rejection applies to every redirect target; the callback need not read the request, response stream, status
        # code, message, headers, or new address.
        del req, fp, code, msg, headers, newurl


_OUTCOMES = {
    "PASSED",
    "FAILED",
    "ERROR",
    "UNSTABLE",
    "CANCELLED",
    "INCOMPLETE",
    "SKIPPED",
}


def _uuid(value: object) -> str:
    """Accept hyphenated UUID strings per the public contract and normalize to lowercase before comparison.

    Normalization lets duplicate cases in different letter cases be recognized.
    """
    if not isinstance(value, str) or str(UUID(value)) != value.lower():
        raise ValueError("Invalid protocol UUID")
    return value.lower()


class Client:
    """
    Pin the service origin, per-request timeout, and response byte limit while keeping Bearer in memory only.

    A retry of the same trigger preserves exactly the same body and idempotency key, and a network error never creates
    a new run request.
    """

    def __init__(self, server: str, token: str, deadline: float):
        """
        Require HTTPS by default and allow HTTP only on loopback for isolated development.

        Embedded credentials and query parameters are forbidden. Each request timeout is bounded by the remaining CI
        budget, avoiding indefinite waits or accidental token leakage when the service is unavailable.
        """
        parsed = urlsplit(server)
        if (
            any((parsed.username, parsed.password, parsed.query, parsed.fragment))
            or parsed.path not in ("", "/")
            or not parsed.hostname
        ):
            raise ValueError("Server must be an origin without credentials or query")
        if parsed.scheme != "https" and not (
            parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost", "::1"}
        ):
            raise ValueError("HTTPS is required outside loopback development")
        self.server, self.token, self.deadline = server.rstrip("/"), token, deadline
        self.opener = build_opener(NoRedirect())

    def remaining(self) -> float:
        """
        Share one monotonic deadline across all requests and recompute the remaining budget before each use.

        The original timeout is never extended. Check again when reading or parsing completes so a passing result cannot
        reach CI after the last response exceeds the deadline.
        """
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        return remaining

    @overload
    def request(
        self,
        path: str,
        method: str = "GET",
        body: dict[str, str] | None = None,
        key: str | None = None,
        *,
        binary: Literal[False] = False,
    ) -> dict[str, object]: ...

    @overload
    def request(
        self,
        path: str,
        method: str = "GET",
        body: dict[str, str] | None = None,
        key: str | None = None,
        *,
        binary: Literal[True],
    ) -> bytes: ...

    @overload
    def request(
        self,
        path: str,
        method: str = "GET",
        body: dict[str, str] | None = None,
        key: str | None = None,
        *,
        binary: bool,
    ) -> bytes | dict[str, object]: ...

    def request(
        self,
        path: str,
        method: str = "GET",
        body: dict[str, str] | None = None,
        key: str | None = None,
        *,
        binary: bool = False,
    ) -> bytes | dict[str, object]:
        """
        Build request paths from validated UUIDs and never follow arbitrary remote addresses from responses.

        JSON requests and safe XML downloads share the bounded response size, and exceeding the limit fails immediately
        instead of interpreting partial results as a complete success report.
        """
        headers = {
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
        }
        if key:
            headers["Idempotency-Key"] = key
        request = Request(
            self.server + path,
            data=None if body is None else json.dumps(body).encode(),
            headers=headers,
            method=method,
        )
        self.remaining()
        request_deadline = self.deadline
        completed: Queue[tuple[bytes | None, Exception | None]] = Queue(maxsize=1)

        def receive() -> None:
            """
            Run the standard HTTP call in a thread so DNS, headers, and slow bodies share one overall limit.

            This prevents a purely idle timeout from being extended by continuous bytes. The thread handles only this
            request, passes exceptions back unchanged, and its daemon flag ensures it cannot block CLI exit after the
            deadline.
            """
            try:
                remaining = request_deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                timeout = min(30, remaining)
                try:
                    response = self.opener.open(request, timeout=timeout)
                except ConnectionError as disconnect:
                    # urllib leaves resets from getresponse unwrapped. Only a trigger still
                    # waiting for headers is replayable with the original idempotency key.
                    if not key:
                        raise
                    raise URLError(disconnect) from disconnect
                with response:
                    data = response.read(4 * 1024 * 1024 + 1)
                completed.put((data, None))
            # Propagate any worker failure to the caller through the same bounded result queue.
            except Exception as error:  # pylint: disable=broad-exception-caught
                completed.put((None, error))

        Thread(target=receive, daemon=True).start()
        try:
            data, error = completed.get(timeout=self.remaining())
        except Empty as error:
            raise TimeoutError from error
        self.remaining()
        if error is not None:
            raise error
        assert data is not None
        if len(data) > 4 * 1024 * 1024:
            raise ValueError("Response exceeds CI limit")
        if binary:
            return data
        try:
            result: object = json.loads(data)["data"]
        except RecursionError as error:
            raise ValueError("Invalid JSON nesting") from error
        if not isinstance(result, dict):
            raise ValueError("Invalid response object")
        self.remaining()
        return result


def _reject_trigger_http_error(error: HTTPError) -> bool:
    """
    Reject 3xx and 4xx trigger responses immediately; only status 500 and above preserves a retry.
    """
    return error.code < 500


def _arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    """
    Require explicit service, workspace, plan, and idempotency key arguments before setting the call budget.
    """
    parser = argparse.ArgumentParser(description="Trigger a VeriQ plan and enforce its CI gate")
    parser.add_argument("--server", required=True)
    parser.add_argument("--workspace", type=lambda value: str(UUID(value)), required=True)
    parser.add_argument("--plan", type=lambda value: str(UUID(value)), required=True)
    parser.add_argument(
        "--key", required=True, help="Stable external invocation key; reuse on retry"
    )
    parser.add_argument("--build-sha")
    parser.add_argument("--timeout", type=float, default=1800)
    parser.add_argument("--poll-interval", type=float, default=2)
    parser.add_argument("--junit", type=Path, default=Path("veriq-junit.xml"))
    return parser.parse_args(argv)


def _run_outcome(run: object, run_id: str) -> str | None:
    """Bind every polling round and report summary to the same run as the trigger receipt.

    Only a known terminal outcome may enter the download phase.
    """
    if not isinstance(run, dict) or _uuid(run["id"]) != run_id:
        raise ValueError("Unexpected run")
    if run["state"] == "FINISHED":
        outcome = run["outcome"]
        if isinstance(outcome, str) and outcome in _OUTCOMES:
            return outcome
    elif run["state"] in {"QUEUED", "RUNNING", "CANCEL_REQUESTED"} and "outcome" not in run:
        return None
    raise ValueError("Invalid run state or outcome")


def _case_outcomes(cases: object) -> dict[str, str]:
    """Bind each case uniquely to a summary outcome and map a missing result to INCOMPLETE.

    The mapping follows the server-safe JUnit contract.
    """
    if not isinstance(cases, list) or len(cases) > 1000:
        raise ValueError("Invalid case list")
    outcomes: dict[str, str] = {}
    for case in cases:
        if not isinstance(case, dict):
            raise ValueError("Invalid case")
        case_id = _uuid(case["id"])
        state, outcome = case["state"], case["outcome"]
        if case_id in outcomes or state not in {"QUEUED", "RUNNING", "FINISHED"}:
            raise ValueError("Duplicate case or invalid case state")
        if outcome is not None and (outcome not in _OUTCOMES or state != "FINISHED"):
            raise ValueError("Invalid case outcome")
        outcomes[case_id] = outcome or "INCOMPLETE"
    return outcomes


def _check_testcase(node: Element, classname: str, failure: str | None) -> None:
    """Accept only server-safe projected cases and fixed failure descriptions.

    Extra skips, output, or nested nodes do not belong to this report.
    """
    if (
        node.tag != "testcase"
        or node.get("classname") != classname
        or set(node.attrib) != {"name", "classname"}
        or len(node) != int(failure is not None)
    ):
        raise ValueError("Unexpected JUnit testcase")
    if failure is not None:
        message = "Run gate did not pass" if classname == "VeriQ.Gate" else "Execution did not pass"
        child = node[0]
        if (
            child.tag != "failure"
            or len(child)
            or child.attrib != {"type": failure, "message": message}
        ):
            raise ValueError("Invalid JUnit failure")


def _validate_junit(suite: Element, run_id: str, outcome: str, cases: dict[str, str]) -> bool:
    """Validate the downloaded report against each run and case identity, with exactly one failed gate case."""
    if (
        suite.tag != "testsuite"
        or suite.get("name") != "VeriQ"
        or _uuid(suite.get("id")) != run_id
        or suite.get("errors", "0") != "0"
        or suite.attrib.keys() - {"name", "id", "tests", "failures", "errors"}
    ):
        raise ValueError("Invalid JUnit suite")
    if any((part or "").strip() for node in suite.iter() for part in (node.text, node.tail)):
        raise ValueError("Unexpected text in JUnit")
    remaining = cases.copy()
    gate_failed = False
    failures = 0
    for node in suite:
        if node.get("name") == "veriq-run-gate":
            if gate_failed:
                raise ValueError("Duplicate JUnit gate")
            _check_testcase(node, "VeriQ.Gate", outcome)
            gate_failed = True
            failures += 1
        else:
            result = remaining.pop(_uuid(node.get("name")))
            failed = result != "PASSED"
            _check_testcase(node, "VeriQ", result if failed else None)
            failures += int(failed)
    if remaining or suite.get("tests") != str(len(suite)) or suite.get("failures") != str(failures):
        raise ValueError("Inconsistent JUnit results")
    if (outcome != "PASSED" or not cases) and not gate_failed:
        raise ValueError("Missing failed run gate")
    return failures == 0


def _wait_for_gate(
    client: Client, run_path: str, run_id: str, interval: float, junit_path: Path
) -> bool:
    """After the terminal outcome freezes, check the mutable authorization gate and publish only a validated report.

    The complete report must pass protocol validation before it can replace caller artifacts.
    """
    while (outcome := _run_outcome(client.request(run_path), run_id)) is None:
        time.sleep(min(interval, client.remaining()))
    report = client.request(run_path + "/ci-report")
    gate_passed = report["gatePassed"]
    if _run_outcome(report["run"], run_id) != outcome or not isinstance(gate_passed, bool):
        raise ValueError("Invalid CI summary")
    cases = _case_outcomes(report["cases"])
    xml = client.request(run_path + "/junit", binary=True)
    try:
        suite = fromstring(xml)
    except LookupError as error:
        raise ValueError("Unknown JUnit encoding") from error
    junit_passed = _validate_junit(suite, run_id, outcome, cases)
    _publish_junit(client, junit_path, suite)
    return outcome == "PASSED" and gate_passed and junit_passed


def _publish_junit(client: Client, junit_path: Path, suite: Element) -> None:
    """Write the validated XML to an exclusive temporary file and replace it atomically after checking budget.

    The temporary file is in the same directory, and atomic replacement isolates concurrent jobs.
    """
    # Re-serialize the validated tree to deliver only safe projection nodes, preventing raw bytes from containing
    # doctypes or processing instructions that the parser already discarded.
    xml = tostring(suite, encoding="utf-8", xml_declaration=True)
    junit_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = NamedTemporaryFile(dir=junit_path.parent, delete=False)
    try:
        with temporary:
            temporary.write(xml)
        client.remaining()
        os.replace(temporary.name, junit_path)
    finally:
        Path(temporary.name).unlink(missing_ok=True)


def main(argv: Sequence[str] | None = None) -> int:
    """
    Trigger, poll, and download as one complete gate flow, exiting zero only after all required gates pass.

    The authoritative terminal outcome must be PASSED, and both the current and execution-time gates must pass.
    Timeouts, cancellation, unknown outcomes, and lost authentication are non-zero, and best-effort cancellation does
    not overwrite the original failure or claim the process has stopped.
    """
    args = _arguments(argv)
    token = os.environ.get("VERIQ_CI_TOKEN", "")
    if not token or not 1 <= args.timeout <= 86400 or not 0.1 <= args.poll_interval <= 60:
        print("A token and bounded timeout/poll interval are required", file=sys.stderr)
        return 2
    deadline = time.monotonic() + args.timeout
    run_path = None
    client = None
    body = {"buildSha": args.build_sha} if args.build_sha else {}
    try:
        client = Client(args.server, token, deadline)
        trigger_path = f"/api/v1/workspaces/{args.workspace}/execution-plans/{args.plan}/trigger"
        for attempt in range(3):
            try:
                receipt = client.request(trigger_path, "POST", body, args.key)
                break
            except (URLError, TimeoutError) as error:
                if isinstance(error, HTTPError) and _reject_trigger_http_error(error):
                    raise
                client.remaining()
                if attempt == 2:
                    raise
        run_id = _uuid(receipt["runId"])
        run_path = f"/api/v1/workspaces/{args.workspace}/runs/{run_id}"
        print("VeriQ Run " + run_id)
        passed = _wait_for_gate(client, run_path, run_id, args.poll_interval, args.junit)
        print("VeriQ gate " + ("passed" if passed else "failed"))
        return 0 if passed else 1
    except (KeyboardInterrupt, TimeoutError):
        if run_path and client:
            try:
                cancellation = Client(args.server, token, time.monotonic() + 10)
                cancellation.request(
                    run_path + "/cancel",
                    "POST",
                    {"reason": "CI interrupted or timed out"},
                )
            except (
                OSError,
                http.client.HTTPException,
                ValueError,
                KeyError,
                TypeError,
            ):
                print("Cancellation could not be confirmed", file=sys.stderr)
        print("CI interrupted or timed out; gate failed", file=sys.stderr)
        return 2
    except HTTPError as error:
        print(f"VeriQ HTTP request failed ({error.code}); gate failed", file=sys.stderr)
        return 2
    except (
        OSError,
        http.client.HTTPException,
        ValueError,
        KeyError,
        TypeError,
        ParseError,
    ):
        print("VeriQ transport or response failed; gate failed", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
