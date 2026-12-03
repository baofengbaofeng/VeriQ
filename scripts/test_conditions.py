"""完整发行测试的先决条件检查读取私有测试配置但不回显内容，确认隔离 MySQL 和匹配 Playwright 浏览器真实可用；
缺失条件直接失败，不能把依赖条件不足转换为跳过成功。

数据库只执行只读版本和当前数据库查询。浏览器独立启动后关闭，不与正式 SDK 门禁并发运行。验证不读取真实模型 Provider
凭证。
"""

import json
import os
import subprocess
from pathlib import Path

from django.db import connections
from pydantic import SecretStr

from srv.config.settings import Settings
from srv.persistence.django_orm import orm_alias
from srv.tests.database_safety import assert_isolated_database


def database() -> None:
    """私有配置必须指向专用 veriq_test 数据库并成功建立真实连接，服务版本必须为 MySQL 8.4；失败对外只给固定英文诊断，
    避免驱动异常将连接串或口令带入构建日志。

    此步骤不迁移、不清空表，因此不会改变已有测试证据。后续会修改数据库的测试另持统一 flock。
    """
    source = Path(os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json"))
    config = json.loads(source.read_bytes())
    dsn = config["mysql_dsn"]
    assert_isolated_database(dsn)
    alias = orm_alias(
        Settings(
            database_url=SecretStr(dsn),
            public_url="https://veriq.example.invalid",
            master_key=SecretStr("0" * 64),
            signing_key=SecretStr("1" * 64),
        )
    )
    connection = connections[alias]
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT VERSION(), DATABASE()")
            version, schema = cursor.fetchone()
            if not str(version).startswith("8.4.") or schema != "veriq_test":
                raise ValueError("MySQL 8.4 and the dedicated veriq_test database are required")
    finally:
        connection.close()


def browser() -> None:
    """使用 SDK 测试锁定的真实 Playwright 元数据核验启动后的 Chromium 版本，浏览器进程在检查完成后立即关闭。"""
    script = """
import { chromium } from "@playwright/test";
import { pinnedChromiumVersion } from "./tests/browser-metadata.ts";

const expectedVersion = pinnedChromiumVersion();
const executablePath = process.env.VERIQ_TEST_CHROMIUM || undefined;
const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
try {
    if (browser.version() !== expectedVersion) throw new Error("Pinned test browser version mismatch");
} finally {
    await browser.close();
}
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd="packages/runner-sdk",
        check=True,
    )


if __name__ == "__main__":
    try:
        database()
    except Exception:
        raise SystemExit("Release test database is unavailable or unsafe") from None
    browser()
    print("Release test conditions verified")
