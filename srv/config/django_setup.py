"""在 HTTP 和独立后台命令中初始化同一 Django 注册表，模型载入从配置与持久化流程解耦。"""

import os

import django
from django.apps import apps


def setup_django() -> None:
    """初始化生产路由和维护命令共用的 Django 应用注册表，应用就绪后的重复入口沿用同一注册表。"""
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "srv.config.django_settings")
    if not apps.ready:
        django.setup()
