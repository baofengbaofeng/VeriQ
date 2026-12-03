"""工作区应用登记角色成员、邀请和服务账号的持久化模型，接口与权限策略从同一领域读取这些事实。"""

from django.apps import AppConfig


class WorkspacesConfig(AppConfig):
    """工作区注册入口给成员、邀请与服务授权模型提供稳定应用标签，便于关系映射识别表所属领域。"""

    name = "srv.workspaces"
    label = "veriq_workspaces"
