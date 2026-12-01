"""为浏览器验收启动独立回环服务，在专用库中完成迁移并装载生成的签发密钥及数据连接夹具。"""

import asyncio
import json
import os
import sys
from pathlib import Path

from sqlalchemy import text
from tornado.httpserver import HTTPServer

from http_dataset_fixture import install

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from database_safety import assert_isolated_database  # noqa: E402

from veriq_server.app import make_app
from veriq_server.bundles.issuer import Issuer
from veriq_server.db import Database
from veriq_server.migrate import migrate
from veriq_server.service import provision_setup_secret
from veriq_server.settings import Settings


async def main():
    """在清理前校验专用数据库名称和表名单，安装浏览器所需的配置，最后关闭服务连接及后台任务。"""
    env = json.loads(
        Path(
            os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json")
        ).read_text(encoding="utf-8")
    )
    model_port = int(os.environ.get("VERIQ_TEST_MODEL_PORT", "18890"))
    assert_isolated_database(env["mysql_dsn"])
    # 浏览器夹具复用缓存中的签发密钥，缺少密钥文件时才初始化签发器，并单独写出公钥供测试调用方读取。
    issuer_path = Path(".superpowers/cache/t14/browser-issuer/issuer.json")
    issuer = Issuer(issuer_path) if issuer_path.exists() else Issuer.initialize(issuer_path)
    Path(".superpowers/cache/t14/browser-issuer-public.json").write_text(
        json.dumps(issuer.public()), encoding="utf-8"
    )
    settings = Settings(
        database_url=env["mysql_dsn"],
        public_url=f"http://127.0.0.1:{os.environ.get('VERIQ_TEST_WEB_PORT', '5173')}",
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
        ai_allowed_base_urls=[
            f"http://127.0.0.1:{model_port}/v1",
            "https://api.openai.com/v1",
            "https://api.anthropic.com/v1",
        ],
        bundle_issuer_path=str(issuer_path),
        approved_engine_inventory_path=os.environ.get("VERIQ_TEST_ENGINE_INVENTORY"),
    )
    install(settings)
    db = Database(settings)
    owned = {
        "veriq_table_query_rows",
        "veriq_table_queries",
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
        "veriq_oauth_grants",
        "veriq_mcp_operations",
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
    async with db.engine.begin() as conn:
        tables = set((await conn.execute(text("SHOW TABLES"))).scalars().all())
        assert tables <= owned
        await conn.execute(text("SET FOREIGN_KEY_CHECKS=0"))
        for table in sorted(tables):
            await conn.execute(text(f"DROP TABLE `{table}`"))
        await conn.execute(text("SET FOREIGN_KEY_CHECKS=1"))
    await migrate(settings)
    await provision_setup_secret(db, "browser-operator-secret")
    application = make_app(settings, db)
    server = HTTPServer(application, max_body_size=3 * 1024 * 1024)
    server.listen(int(os.environ.get("VERIQ_TEST_API_PORT", "8888")), "127.0.0.1")
    try:
        await asyncio.Event().wait()
    finally:
        server.stop()
        await server.close_all_connections()
        await application.settings["notification_watcher"].close()
        await application.settings["table_query_sweeper"].close()
        await db.close()


asyncio.run(main())
