"""历史资源包登记应用保留归档清单的数据库映射，为兼容仍受支持的资源包查询及历史输入提供记录。"""

from django.apps import AppConfig


class BundlesConfig(AppConfig):
    """历史资源包的应用配置标记已有归档记录的归属，供兼容接口通过 Django 获取模型元数据。"""

    name = "srv.bundles"
    label = "veriq_bundles"
