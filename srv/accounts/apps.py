"""账号应用登记员工、认证授予、密码、会话与重置令牌的 Django 模型，覆盖员工身份生命周期。"""

from django.apps import AppConfig


class AccountsConfig(AppConfig):
    """员工账户模型通过此标签跟踪登录与重置数据，工作区成员身份和设备凭据各归所属领域管理。"""

    name = "srv.accounts"
    label = "veriq_accounts"
