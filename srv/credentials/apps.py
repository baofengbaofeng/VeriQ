"""凭据应用在 Django 注册密钥引用、凭据版本与认证适配器，实际加解密继续通过领域服务完成。"""

from django.apps import AppConfig


class CredentialsConfig(AppConfig):
    """凭据模型所属的 Django 应用标签，供数据库映射和路由引用定位表元数据与现行版本记录。"""

    name = "srv.credentials"
    label = "veriq_credentials"
