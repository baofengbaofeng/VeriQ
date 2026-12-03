"""资源应用登记可发布资产、版本、草稿、依赖和验证回执，数据集沿用资源修订与发布的领域边界。"""

from django.apps import AppConfig


class ResourcesConfig(AppConfig):
    """资源域统一注册版本及验证事实的映射，数据集与其它资产使用同一 Django 应用标签查询资源表。"""

    name = "srv.resources"
    label = "veriq_resources"
