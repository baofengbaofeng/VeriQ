"""桌面验收服务持有全仓专用测试库锁，使用隔离签发者显式晋升真实生产器候选，并允许测试停止控制平面后保持业务站点在线；
不插入伪造回执、资源版本或离线报告来替代实际 Agent 执行。
"""

import asyncio
import json
import os
import re
import signal
import sys
from pathlib import Path

from desktop_http import LoopbackServer, Request, Response
from desktop_oauth import DesktopOAuth

from srv.config.asgi import control_server, make_asgi_app
from srv.config.installation import provision_setup_secret
from srv.config.settings import Settings
from srv.execution.promote_engine import promote_engine
from srv.execution.services.engines import ApprovedEngines
from srv.execution.services.server_compilation import serve_compiler
from srv.persistence.db import Database
from srv.persistence.django_orm import orm_alias
from srv.persistence.migrate import migrate
from srv.tests.database_safety import assert_isolated_database, reset_isolated_tables


class BusinessFixture:
    """业务夹具只提供真实浏览器可访问的本机页面和受固定合成凭证保护的身份端点，测试可显式暂停页面响应以观察活动
    Run；该控制不改变平台状态，也不直接写入用例结果或停止回执。
    """

    def __init__(self):
        self.release = asyncio.Event()
        self.release.set()
        self.waiting = 0

    async def respond(self, request: Request) -> Response:
        """暂停和释放只控制业务页面的等待事件，观察者仍可请求录制页面、身份端点和实际到达屏障的浏览器数量。"""
        if request.method == "POST":
            if request.path == "/__hold":
                self.release.clear()
            elif request.path == "/__release":
                self.release.set()
            else:
                return Response({"held": not self.release.is_set()}, status=404)
            return Response({"held": not self.release.is_set()})
        if request.method != "GET":
            return Response(status=405)
        if request.path == "/__state":
            return Response({"waiting": self.waiting})
        if request.path == "/recording":
            return Response(
                '<body style="margin:0"><button veriq-id="apply" style="width:180px;height:70px" '
                'onclick="globalThis.recordingActivations=(globalThis.recordingActivations||0)+1">Apply</button>'
                '<input value="private-form-marker" style="display:block"></body>'
            )
        if request.path == "/me":
            if request.header("Authorization") != "Bearer synthetic-desktop-secret":
                return Response({"error": "unauthorized"}, status=401)
            return Response({"id": "reader"})
        self.waiting += 1
        try:
            await self.release.wait()
        finally:
            self.waiting -= 1
        return Response('<html><h1 veriq-id="ready">Desktop business ready</h1></html>')


async def main():
    """建立专用测试平台及独立业务站点，初次运行仅重建允许清单中的 veriq_test 表；恢复模式保留原安装、签发者和回执，
    由外层驱动持有全仓数据库锁，真实候选仍通过正式晋升函数检查。
    """
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    assert_isolated_database(env["mysql_dsn"])
    evidence = Path(sys.argv[1])
    evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
    from srv.bundles.issuer import Issuer

    issuer_path = evidence / "issuer.json"
    issuer = Issuer(issuer_path) if issuer_path.exists() else Issuer.initialize(issuer_path)
    (evidence / "issuer-public.json").write_text(json.dumps(issuer.public()))
    inventory = evidence / "approved-inventory.json"
    resume = "--resume" in sys.argv
    if not resume:
        inventory.write_text(json.dumps({"schemaVersion": "1.0", "engines": []}))
    # 候选覆盖必须由测试启动器同时给出目录、版本和规范摘要，任何缺失都在建库前失败；正式晋升仍负责完整文件库存校验，
    # 下面的摘要比较额外绑定本轮生产阶段，不能把新字节冒充旧候选身份。
    candidate = [
        os.environ.get(name)
        for name in (
            "VERIQ_TEST_ENGINE_DIRECTORY",
            "VERIQ_TEST_ENGINE_VERSION",
            "VERIQ_TEST_ENGINE_HASH",
        )
    ]
    if any(value is not None for value in candidate):
        if not all(candidate):
            raise ValueError("INCOMPLETE_TEST_ENGINE")
        directory, version, expected_hash = candidate
        if (
            not Path(directory).is_absolute()
            or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?", version)
            or not re.fullmatch(r"[a-f0-9]{64}", expected_hash)
        ):
            raise ValueError("INVALID_TEST_ENGINE")
    else:
        directory, version, expected_hash = (
            "work/t18-engine-verified",
            "1.0.0",
            "4ac7053892d4dbeb957fbda59d9b70dd13a1b5b4ea3ea7acce310b9bfc431bcd",
        )
    compiler_tools = [
        os.environ.get(name)
        for name in (
            "VERIQ_TEST_COMPILER_NODE",
            "VERIQ_TEST_COMPILER_NPM",
            "VERIQ_TEST_COMPILER_TSX",
        )
    ]
    if any(compiler_tools) and not all(compiler_tools):
        raise ValueError("INCOMPLETE_TEST_COMPILER")
    api_port = int(os.environ.get("VERIQ_TEST_API_PORT", "8888"))
    if not 1 <= api_port <= 65535:
        raise ValueError("INVALID_TEST_API_PORT")
    oauth = DesktopOAuth(probe_key=os.environ.get("VERIQ_TEST_OAUTH_PROBE_KEY"))
    settings = Settings(
        employee_oauth=oauth.settings,
        database_url=env["mysql_dsn"],
        public_url=f"http://127.0.0.1:{api_port}",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        ai_allowed_base_urls=[
            "http://127.0.0.1:18890/v1",
            "https://api.openai.com/v1",
            "https://api.anthropic.com/v1",
        ],
        bundle_issuer_path=str(issuer_path),
        approved_engine_inventory_path=str(inventory),
        validation_engine_version=version,
        server_compiler_release_dir=directory if all(compiler_tools) else None,
        server_compiler_node_path=compiler_tools[0],
        server_compiler_npm_cli_path=compiler_tools[1],
        server_compiler_tsx_path=compiler_tools[2],
    )
    with (Path(directory) / "inventory.json").open("rb") as stream:
        selected_raw = stream.read(2 * 1024 * 1024 + 1)
    _, selected_hash = ApprovedEngines(settings, selected_raw).require(version)
    assert selected_hash == expected_hash, "TEST_ENGINE_HASH_MISMATCH"
    identity = await promote_engine(settings, Path(directory))
    assert identity == expected_hash, "TEST_ENGINE_HASH_MISMATCH"
    print("Production candidate promoted", identity, flush=True)
    db = Database(settings)
    if not resume:
        await reset_isolated_tables(db)
        await migrate(settings)
        await provision_setup_secret(settings, "browser-operator-secret")
    app = make_asgi_app(settings, db)
    control_lock = asyncio.Lock()
    control = None

    async def start_control():
        nonlocal control
        async with control_lock:
            if control is not None:
                return
            listener = control_server(app, "127.0.0.1", api_port)
            task = asyncio.create_task(listener.serve())
            try:
                async with asyncio.timeout(10):
                    while not listener.started:
                        if task.done():
                            await task
                            raise RuntimeError("Desktop acceptance control service did not start")
                        await asyncio.sleep(0.01)
            except BaseException:
                listener.should_exit = True
                await asyncio.gather(task, return_exceptions=True)
                raise
            control = listener, task

    async def stop_control():
        nonlocal control
        async with control_lock:
            if control is not None:
                listener, task = control
                control = None
                listener.should_exit = True
                await task

    fixture = BusinessFixture()
    business = LoopbackServer(fixture.respond, 18891)
    ended = asyncio.Event()
    compiler = None
    loop = asyncio.get_running_loop()

    async def offline():
        """断网阶段只停止控制平台监听并关闭它已建立的连接，独立业务站点继续保持可达；这样离线执行需要真实签名缓存和业务
        访问，不能因所有网络都关闭而把环境错误当作业务结果。
        """
        await stop_control()
        print("Control platform stopped", flush=True)

    async def online():
        """恢复阶段重新监听相同控制 Origin 并复用原应用与数据库连接，保留设备身份、导入回执和安装加密材料；
        这个操作不重新初始化数据库，因此回传幂等验证仍针对同一次原始执行。
        """
        await start_control()
        print("Control platform restored", flush=True)

    loop.add_signal_handler(signal.SIGUSR1, lambda: asyncio.create_task(offline()))
    loop.add_signal_handler(signal.SIGUSR2, lambda: asyncio.create_task(online()))
    loop.add_signal_handler(signal.SIGTERM, ended.set)
    try:
        await oauth.start(orm_alias(settings), settings.public_url)
        await start_control()
        await business.start()
        if all(compiler_tools):
            compiler = asyncio.create_task(serve_compiler(db, settings, ended, once=False))
        print("Desktop acceptance services ready", flush=True)
        await ended.wait()
    finally:
        fixture.release.set()
        await stop_control()
        await business.close()
        if compiler:
            await compiler
        await oauth.close()
        await app.close()
        await db.close()


if __name__ == "__main__":
    asyncio.run(main())
