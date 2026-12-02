"""桌面验收服务持有全仓专用测试库锁，使用隔离签发者显式晋升真实生产器候选，并允许测试停止控制平面后保持业务站点在线；
不插入伪造回执、资源版本或离线报告来替代实际 Agent 执行。
"""

import asyncio
import json
import os
import re
import signal
import sys
from tornado.web import Application, RequestHandler
from veriq_server.promote_engine import promote_engine
from veriq_server.services.engines import ApprovedEngines
from veriq_server.services.server_compilation import serve_compiler
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.engine import make_url
from tornado.httpserver import HTTPServer

from veriq_server.control_asgi import control_server, make_asgi_app
from veriq_server.db import Base, Database
from veriq_server.migrate import migrate
from veriq_server.service import provision_setup_secret
from veriq_server.settings import Settings
from desktop_oauth import DesktopOAuth


async def main():
    """建立专用测试平台及独立业务站点，初次运行仅重建允许清单中的 veriq_test 表；恢复模式保留原安装、签发者和回执，
    由外层驱动持有全仓数据库锁，真实候选仍通过正式晋升函数检查。
    """
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    assert make_url(env["mysql_dsn"]).database == "veriq_test"
    evidence = Path(sys.argv[1])
    evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
    from veriq_server.bundles.issuer import Issuer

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
    owned = {
        "veriq_execution_plans",
        "veriq_offline_imports",
        "veriq_offline_import_keys",
        "veriq_offline_attempts",
        "veriq_offline_import_uploads",
        "veriq_bundles",
        "veriq_bundle_exports",
        "veriq_ai_providers",
        "veriq_ai_generations",
        "veriq_agent_settings",
        "veriq_agent_sessions",
        "veriq_agent_turns",
        "veriq_agent_tasks",
        "veriq_agent_form_receipts",
        "veriq_notification_events",
        "veriq_notifications",
        "veriq_notification_inbox_states",
        "veriq_runs",
        "veriq_case_executions",
        "veriq_attempts",
        "veriq_capacity_pools",
        "veriq_resource_leases",
        "veriq_claim_receipts",
        "veriq_attempt_events",
        "veriq_attempt_uploads",
        "veriq_maintenance_receipts",
        "veriq_service_accounts",
        "veriq_service_tokens",
        "veriq_runtimes",
        "veriq_runtime_bindings",
        "veriq_runtime_grants",
        "veriq_runtime_enrollments",
        "veriq_runtime_tokens",
        "veriq_secret_refs",
        "veriq_secret_versions",
        "veriq_auth_adapter_versions",
        "veriq_installation",
        "veriq_users",
        "veriq_user_sessions",
        "veriq_user_tokens",
        "veriq_audit_logs",
        "veriq_alembic_version",
        "veriq_workspaces",
        "veriq_workspace_members",
        "veriq_workspace_invites",
        "veriq_resources",
        "veriq_resource_drafts",
        "veriq_resource_versions",
        "veriq_resource_dependencies",
        "veriq_artifacts",
        "veriq_artifact_deletions",
        "veriq_artifact_publications",
        "veriq_jobs",
        "veriq_validation_receipts",
    }
    if not resume:
        owned.update(Base.metadata.tables)
        async with db.engine.begin() as conn:
            tables = set((await conn.execute(text("SHOW TABLES"))).scalars().all())
            assert tables <= owned
            await conn.execute(text("SET FOREIGN_KEY_CHECKS=0"))
            for table in sorted(tables):
                await conn.execute(text(f"DROP TABLE `{table}`"))
            await conn.execute(text("SET FOREIGN_KEY_CHECKS=1"))
        await migrate(settings)
        await provision_setup_secret(db, "browser-operator-secret")
    oauth.start(db, settings.public_url)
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

    await start_control()
    business_release = asyncio.Event()
    business_release.set()
    business_waiting = 0

    class Business(RequestHandler):
        """业务夹具只提供真实浏览器可访问的本机页面和受固定合成凭证保护的身份端点，测试可显式暂停页面响应以观察活动
        Run；该控制不改变平台状态，也不直接写入用例结果或停止回执。
        """

        async def post(self):
            """暂停和释放只作用于业务页面的 asyncio Event，允许验收准确观察 Run 跨窗口退出期间仍在等待；
            未知控制路径返回错误，事件恢复后页面继续由真实浏览器访问并执行断言。
            """
            if self.request.path == "/__hold":
                business_release.clear()
            elif self.request.path == "/__release":
                business_release.set()
            else:
                self.set_status(404)
            self.finish({"held": not business_release.is_set()})

        async def get(self):
            """身份端点严格检查合成 Bearer 凭证，其余页面在释放事件后返回可见业务内容；等待计数在 finally 中回收，
            用于判断浏览器实际到达请求边界，而不是以任意睡眠猜测执行进度。
            """
            nonlocal business_waiting
            if self.request.path == "/__state":
                self.finish({"waiting": business_waiting})
                return
            if self.request.path == "/recording":
                self.set_header("Content-Type", "text/html")
                self.finish(
                    '<body style="margin:0"><button veriq-id="apply" style="width:180px;height:70px" '
                    'onclick="globalThis.recordingActivations=(globalThis.recordingActivations||0)+1">Apply</button>'
                    '<input value="private-form-marker" style="display:block"></body>'
                )
                return
            if self.request.path == "/me":
                if self.request.headers.get("Authorization") != "Bearer synthetic-desktop-secret":
                    self.set_status(401)
                    self.finish({"error": "unauthorized"})
                    return
                self.finish({"id": "reader"})
            else:
                business_waiting += 1
                try:
                    await business_release.wait()
                finally:
                    business_waiting -= 1
                self.set_header("Content-Type", "text/html")
                self.finish('<html><h1 veriq-id="ready">Desktop business ready</h1></html>')

    business = HTTPServer(Application([(r"/.*", Business)]))
    business.listen(18891, "127.0.0.1")
    ended = asyncio.Event()
    compiler = (
        asyncio.create_task(serve_compiler(db, settings, ended, once=False))
        if all(compiler_tools)
        else None
    )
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
    print("Desktop acceptance services ready", flush=True)
    try:
        await ended.wait()
    finally:
        business_release.set()
        await stop_control()
        business.stop()
        await business.close_all_connections()
        if compiler:
            await compiler
        await oauth.close()
        await app.close()
        await db.close()


asyncio.run(main())
