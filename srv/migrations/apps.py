"""为 MySQL 物理迁移注册独立应用标签，使安装进度由 Django 的迁移记录器维护。"""

from django.apps import AppConfig


class PhysicalSchemaConfig(AppConfig):
    """以固定独立应用标签登记发行迁移，避免各业务域映射现有物理表的非托管模型拥有迁移历史。"""

    name = "srv.migrations"
    label = "veriq_schema"
