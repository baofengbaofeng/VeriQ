"""在专用浏览器测试库内填充历史版本，原发布版本的业务编号、来源和制品字节留作真实分页验证。"""

import asyncio
import json
import os
import sys
from pathlib import Path
from uuid import UUID, uuid4

from django.db import connections

from srv.config.settings import Settings
from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def main() -> None:
    """将选定的首发版本移至第三十一号，前三十条保留完全相同的已冻结物理内容供浏览器定位。"""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from database_safety import assert_isolated_database

    path = Path(os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json"))
    dsn = json.loads(path.read_text(encoding="utf-8"))["mysql_dsn"]
    assert_isolated_database(dsn)
    alias = orm_alias(
        Settings(
            database_url=dsn,
            public_url="http://127.0.0.1:18889",
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )
    versions = [str(UUID(value)) for value in sys.argv[1:]]

    def seed():
        """在同一个安装事务内复制完整物理列，原行、唯一序号与冻结数据在提交前保持一致。"""
        connection = connections[alias]
        with connection.cursor() as cursor:
            cursor.execute("SELECT DATABASE()")
            assert cursor.fetchone() == ("veriq_test",)
            for version_id in versions:
                cursor.execute(
                    "SELECT * FROM veriq_resource_versions WHERE business_id = %s FOR UPDATE",
                    (version_id,),
                )
                existing = cursor.fetchone()
                assert existing is not None and cursor.fetchone() is None
                values = dict(
                    zip((column[0] for column in cursor.description), existing, strict=True)
                )
                values.pop("id")
                assert values["version_no"] == 1
                cursor.execute(
                    "UPDATE veriq_resource_versions SET version_no = 31 WHERE business_id = %s",
                    (version_id,),
                )
                columns = ", ".join(connection.ops.quote_name(name) for name in values)
                placeholders = ", ".join(["%s"] * len(values))
                rows = [
                    {
                        **values,
                        "business_id": str(uuid4()),
                        "version_no": index,
                        "draft_revision": 1000 + index,
                    }
                    for index in range(1, 31)
                ]
                cursor.executemany(
                    f"INSERT INTO veriq_resource_versions ({columns}) VALUES ({placeholders})",
                    [tuple(row.values()) for row in rows],
                )

    await run_orm_transaction(alias, seed, lock_installation=True)


if __name__ == "__main__":
    asyncio.run(main())
