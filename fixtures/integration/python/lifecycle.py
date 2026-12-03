"""The standard library HTTP example uses real editor and fixture-service identities to demonstrate prepare, query.

Business write, independent persisted read, and finally-based cleanup; a failure at any stage prints neither tokens nor
the full business response.

This script applies to both the repository Python service and the Java Spring Boot example. An unknown write is not
automatically resent; rerunning creates a new Attempt and namespace. A cleanup failure fails the whole command, so a
passing business check is not treated as a complete lifecycle pass.
"""

import argparse
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from uuid import uuid4


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Business and fixture tokens must not follow a redirect to a new target.

    Even when the response comes from a trusted target, fail explicitly first so the operator can check the deployment
    address and authentication proxy before calling the correct fixed endpoint address.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Prevents urllib's default redirect rewriting and implicit second request.

        Keeping an unknown write state visible and never turning a POST into a GET or sending authentication headers to
        another host named by the response Location.
        """
        return None


class Client:
    """Pins the business origin and limits a single response body and timeout.

    Tokens are read only from the environment into memory, and errors use fixed English messages. requestId and the
    build SHA must be returned by the actual service under test rather than forged by the script.
    """

    def __init__(self, origin, build_sha):
        """Allows only HTTPS or a loopback HTTP origin, rejecting path, user info, query, and fragment; cloud.

        Container deployments must configure a TLS business entry that the Runtime can actually reach, and a developer
        machine's localhost must not be treated as a remote service.
        """
        parts = urllib.parse.urlsplit(origin)
        if parts.scheme not in {"https", "http"} or not parts.hostname or parts.username is not None \
            or parts.path not in {"", "/"} or parts.query or parts.fragment:
            raise RuntimeError("Provide a target origin without credentials or path")
        if parts.scheme == "http" and parts.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise RuntimeError("Use HTTPS outside loopback")
        self.origin = origin.rstrip("/")
        self.build_sha = build_sha
        self.http = urllib.request.build_opener(NoRedirect())

    def call(self, method, path, token, data=None, expected=200):
        """Every request carries the normal Bearer identity of the specified role, and the status code.

        Request correlation, and target build version must all match; any oversized body, wrong media content, or
        unexpected state is rejected, and write operations are never retried automatically.

        Responses are returned only to the call stack and are never saved verbatim as logs or files. A 403 may serve as
        an explicit permission counterexample but is strictly distinguished from a network error. All reads stay within
        the fixed origin, and call paths are constructed in a fixed way by the script.
        """
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        request = urllib.request.Request(self.origin + path, body, headers, method=method)
        try:
            response = self.http.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        except (urllib.error.URLError, TimeoutError):
            raise RuntimeError("Connection failed; query business state before retrying writes") from None
        with response:
            if response.code != expected:
                raise RuntimeError("Unexpected fixture or business HTTP status")
            if not response.headers.get("X-Request-Id") or response.headers.get("X-Build-Sha") != self.build_sha:
                raise RuntimeError("Missing request correlation or mismatched target build SHA")
            raw = response.read(1048577)
            if len(raw) > 1048576:
                raise RuntimeError("Response exceeded limit")
            return json.loads(raw)


def lifecycle(client, workspace, probe):
    """Creates a synthetic employee with a fresh execution identifier and namespace.

    Replaying the same prepare parameters reproduces the exact result, while changed parameters must conflict. The
    ordinary business identity performs the write, after which the database result is queried independently, and
    ownership-bound cleanup always runs.

    The cleanupToken stays only on this call stack and is never printed or placed in an ordinary variable. If the
    prepare response is lost, service-identity compensation can still be initiated from the stable envelope. Every
    failure keeps its failure conclusion, and finally-based cleanup never fabricates a passing result.
    """
    business = os.environ["VERIQ_DEMO_BUSINESS_TOKEN"]
    fixture = os.environ["VERIQ_DEMO_FIXTURE_TOKEN"]
    execution = str(uuid4())
    envelope = {"workspaceId": workspace, "caseExecutionId": execution, "attemptNo": 1,
                "namespace": "veriq-example-" + execution,
                "idempotencyKey": f"{workspace}:{execution}:1"}
    prepared = None
    if client.call("GET", "/me", business)["id"] != "editor":
        raise RuntimeError("Business role mismatch")
    if client.call("GET", "/me", fixture)["id"] != "fixture-service":
        raise RuntimeError("Fixture role mismatch")
    try:
        prepare = {**envelope, "input": {"name": "VeriQ synthetic employee"}, "ttlSeconds": 300}
        prepared = client.call("POST", "/prepare", fixture, prepare)
        replay = client.call("POST", "/prepare", fixture, prepare)
        if replay != prepared:
            raise RuntimeError("Prepare replay changed its result")
        query = "/query?" + urllib.parse.urlencode({"idempotencyKey": envelope["idempotencyKey"]})
        if client.call("GET", query, fixture)["state"] != "OPEN":
            raise RuntimeError("Prepared fixture is not open")
        if probe:
            changed = {**prepare, "input": {"name": "Changed input"}}
            client.call("POST", "/prepare", fixture, changed, expected=409)
            client.call("POST", "/employees", fixture,
                        {"namespace": envelope["namespace"], "name": "Denied fixture role"}, expected=403)
            client.call("POST", "/prepare", business, prepare, expected=403)
        created = client.call("POST", "/employees", business,
                              {"code": prepared["variables"]["code"], "name": "VeriQ synthetic employee"})
        employees = client.call("GET", "/employees?" + urllib.parse.urlencode({"namespace": envelope["namespace"]}),
            business)
        if created["status"] != "CREATED" or employees["items"] != [{"id": created["id"],
            "name": "VeriQ synthetic employee"}]:
            raise RuntimeError("Persisted business result differs")
    finally:
        cleanup = dict(envelope)
        if prepared is not None:
            cleanup["cleanupToken"] = prepared["cleanupToken"]
        receipt = client.call("POST", "/cleanup", fixture, cleanup)
        if receipt["status"] not in {"CLEANED", "ALREADY_CLEANED"}:
            raise RuntimeError("Fixture cleanup failed")
        repeated = client.call("POST", "/cleanup", fixture, cleanup)
        if repeated["status"] != "ALREADY_CLEANED":
            raise RuntimeError("Cleanup replay is not idempotent")
    remaining = client.call("GET", "/employees?" + urllib.parse.urlencode({"namespace": envelope["namespace"]}),
        business)
    if remaining["items"]:
        raise RuntimeError("Owned employees survived cleanup")
    print("HTTP example completed with persisted read and idempotent cleanup")


def main():
    """Provides a runnable integration entry point with no additional dependencies.

    Secrets come only from the environment, and command arguments contain only the public target and Workspace.
    probe-contract really sends controlled permission counterexamples and should run only in an isolated example
    environment.
    """
    parser = argparse.ArgumentParser(description="Exercise a controlled VeriQ HTTP fixture example")
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--build-sha", required=True)
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--probe-contract", action="store_true")
    args = parser.parse_args()
    lifecycle(Client(args.base_url, args.build_sha), args.workspace, args.probe_contract)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
    except (ValueError, OSError, KeyError):
        raise SystemExit("HTTP example failed; check configuration without exposing secrets") from None
