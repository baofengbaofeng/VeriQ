"""为真实接口测试提供独占的回环服务、已迁移的专用数据库及响应契约校验，并在用例结束后释放连接。"""

import os
import re
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from database_safety import reset_isolated_tables

import boto3
import httpx
import pytest
from moto.server import ThreadedMotoServer
from sqlalchemy.engine import make_url
from tornado.netutil import bind_sockets

from control_fixture import listen_control
from veriq_server.db import Database, Installation
from veriq_server.migrate import migrate
from veriq_server.service import provision_setup_secret
from veriq_server.settings import Settings
from veriq_server.validation import api_document, validate_api


async def _validate_response(response: httpx.Response) -> None:
    """读取完整响应并查找匹配的路径、方法和状态码，对声明了公开结构的响应校验其实际返回内容。"""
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
    """在站点启动时接纳用例提供的可选守卫，并将同一契约校验器交给守卫以处理包含实例的失败诊断。"""
    if "veriq_response_guard" not in request.fixturenames:
        return [validate]
    guard = request.getfixturevalue("veriq_response_guard")

    async def guarded_response(response: httpx.Response) -> None:
        """在首次匿名安装请求及之后的响应中沿用同一个守卫，依次扫描响应并调用原有公开契约检查。"""
        await guard(response, validate)

    return [guarded_response]


def _start_storage(request, monkeypatch):
    """只对指定对象存储的用例启动回环模拟服务并创建存储桶，将连接配置和服务实例交给站点夹具。"""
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
async def _site(request, monkeypatch, site_environment, *, prepare=None):
    """重建表前核对测试数据库名称及现有表名单，再运行真实迁移并启动带契约校验的回环站点供当前用例独占。"""
    env = site_environment
    model_port = int(os.environ.get("VERIQ_TEST_MODEL_PORT", "18890"))
    private_path = request.getfixturevalue("tmp_path")
    assert make_url(env["mysql_dsn"]).database == "veriq_test"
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
        if prepare is not None:
            await prepare(db)
        await migrate(settings)
        initialized = False
        if prepare is not None:
            async with db.sessions() as session:
                initialized = (await session.get(Installation, 1)).initialized
        if not initialized:
            await provision_setup_secret(db, "operator-secret")
        sockets = bind_sockets(urlsplit(settings.public_url).port, "127.0.0.1")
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
    """清库、迁到当前版本并启动标准测试站点。"""
    async with _site(request, monkeypatch, site_environment) as running:
        yield running


@pytest.fixture
def historical_site(request, monkeypatch, site_environment):
    """在启动当前应用前，从清库状态运行指定的历史迁移和数据设置。"""

    def start(prepare):
        return _site(request, monkeypatch, site_environment, prepare=prepare)

    return start


@pytest.fixture
async def legacy_database(site_environment):
    """提供空的隔离库，由测试选择实际旧版修订进行验证。"""
    database = Database(
        Settings(
            database_url=site_environment["mysql_dsn"],
            public_url="http://127.0.0.1:18889",
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )
    try:
        await reset_isolated_tables(database)
        yield database
    finally:
        await database.close()
