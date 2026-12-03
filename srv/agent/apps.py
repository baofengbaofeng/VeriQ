"""会话代理应用收纳会话、轮次、任务、设置与表单回执的 Django 映射，关联工作区私有历史。"""

from django.apps import AppConfig


class AgentConfig(AppConfig):
    """代理应用的注册身份覆盖会话与任务记录，供路由以代理域的模型定位交互回执和历史投影。"""

    name = "srv.agent"
    label = "veriq_agent"
