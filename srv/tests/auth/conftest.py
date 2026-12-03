"""Provide an exclusive loopback service, migrated dedicated database.

Response-contract validation for real interface tests, releasing connections after each case.
"""

import os
import re
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from database_safety import assert_isolated_database, reset_isolated_tables

import boto3
import httpx
import pytest
from moto.server import ThreadedMotoServer

from control_fixture import bind_loopback_sockets, listen_control
from srv.persistence.db import Database
from srv.persistence.migrate import migrate
from srv.config.installation import provision_setup_secret
from srv.config.settings import Settings
from srv.core.validation import api_document, validate_api


async def _validate_response(response: httpx.Response) -> None:
    """Read the complete response and find the matching path, method, and status code.

    Validate the actual returned content for responses declaring a public structure.
    """
    await response.aread()
    document = api_document()
    for path, operations in document["paths"].items():
        pattern = re.sub(r"\{[^}]+\}", "[^/]+", path)
        if re.fullmatch(pattern, response.request.url.path):
            operation = operations.get(response.request.method.lower())
            if operation:
                descriptor = operation["responses"].get(str(response.status_code))
                if descriptor and "application/json" in descriptor.get("content", {}):
                    schema = descriptor["content"]["application/json"]["schema"]
                    name = schema["$ref"].rsplit("/", 1)[-1]
                    validate_api(name, response.json())
            break


def _response_hooks(
    request: pytest.FixtureRequest, validate: Callable[[httpx.Response], Awaitable[None]]
) -> list[Callable[[httpx.Response], Awaitable[None]]]:
    """Accept the optional guard provided by the case at site startup.

    Hand the same contract validator to the guard to handle failure diagnostics containing instances.
    """
    if "veriq_response_guard" not in request.fixturenames:
        return [validate]
    guard = request.getfixturevalue("veriq_response_guard")

    async def guarded_response(response: httpx.Response) -> None:
        """Use the same guard for the first anonymous setup request and later responses.

        Scan each response and then call the original public-contract check.
        """
        await guard(response, validate)

    return [guarded_response]


def _start_storage(request, monkeypatch):
    """Start the loopback mock service and create a bucket only for cases using the specified object storage.

    Hand connection configuration and the service instance to the site fixture.
    """
    if getattr(request, "param", "FILE") != "S3":
        return None, {}
    for key, value in {
        "AWS_ACCESS_KEY_ID": "synthetic-test",
        "AWS_SECRET_ACCESS_KEY": "synthetic-test",
        "AWS_EC2_METADATA_DISABLED": "true",
    }.items():
        monkeypatch.setenv(key, value)
    moto = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    moto.start()
    host, port = moto.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    boto3.client("s3", endpoint_url=endpoint, region_name="us-east-1").create_bucket(
        Bucket="veriq-review"
    )
    return moto, {
        "artifact_backend": "S3",
        "artifact_s3_endpoint": endpoint,
        "artifact_s3_bucket": "veriq-review",
    }


@asynccontextmanager
async def _site(request, monkeypatch, site_environment):
    """Before rebuilding tables, verify the test database name and existing table list, then run real migrations.

    Start a loopback site with contract validation exclusive to the current case.
    """
    env = site_environment
    model_port = int(os.environ.get("VERIQ_TEST_MODEL_PORT", "18890"))
    private_path = request.getfixturevalue("tmp_path")
    assert_isolated_database(env["mysql_dsn"])
    moto, storage = _start_storage(request, monkeypatch)
    settings = Settings(
        **storage,
        database_url=env["mysql_dsn"],
        public_url=(
            f"http://127.0.0.1:{os.environ['VERIQ_TEST_HTTP_PORT']}"
            if "VERIQ_TEST_HTTP_PORT" in os.environ
            else env.get("public_url", "http://127.0.0.1:18889")
        ),
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        artifact_directory=str(private_path / "artifacts"),
        audit_spool_directory=str(private_path / "audit-spool"),
        ai_allowed_base_urls=[
            f"http://127.0.0.1:{model_port}/v1",
            "https://api.openai.com/v1",
            "https://api.anthropic.com/v1",
        ],
        approved_engine_inventory_path=env.get("approved_engine_inventory_path"),
    )
    if "dataset_deployment" in request.fixturenames:
        settings.dataset_connections = request.getfixturevalue("dataset_deployment")
    if "oauth_deployment" in request.fixturenames:
        settings.employee_oauth = request.getfixturevalue("oauth_deployment").configuration
    db = Database(settings)
    try:
        await reset_isolated_tables(db)
        await migrate(settings)
        await provision_setup_secret(settings, "operator-secret")
        sockets = bind_loopback_sockets(urlsplit(settings.public_url).port, "127.0.0.1")
        async with listen_control(settings, db, sockets):
            async with httpx.AsyncClient(
                base_url=settings.public_url,
                headers={"Origin": settings.public_url},
                trust_env=False,
                event_hooks={"response": _response_hooks(request, _validate_response)},
                timeout=30,
            ) as c:
                state = await c.get("/api/v1/setup")
                c.headers["X-CSRF-Token"] = state.json()["data"]["csrfToken"]
                yield c, db
    finally:
        await db.close()
        if moto:
            moto.stop()


@pytest.fixture
async def site(request, monkeypatch, site_environment):
    """Clear the database, migrate to the current version, and start the standard test site."""
    async with _site(request, monkeypatch, site_environment) as running:
        yield running
