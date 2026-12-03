"""在空的专用 MySQL 库创建首个 Django 发行的完整物理结构，当前运行模型继续以非托管方式注册。"""

# Django 的迁移图按带编号的模块名注册和排序，此文件名同时是已部署数据库记录引用的固定迁移标识。
# pylint: disable=invalid-name
from collections.abc import Sequence
from typing import ClassVar

from django.db import migrations

from srv.migrations.bootstrap import install_mysql_schema


class Migration(migrations.Migration):
    """使用 Django 的前向迁移记录器确认初始化，MySQL 隐式提交的 DDL 由可验证进度保护。"""

    initial = True
    atomic = False
    dependencies: ClassVar[Sequence[tuple[str, str]]] = []
    operations = [migrations.RunPython(install_mysql_schema, atomic=False)]
