"""通知应用登记事件、通知条目和收件箱状态，用于从已提交事件派生当前收件人可见的列表投影。"""

from django.apps import AppConfig


class NotificationsConfig(AppConfig):
    """通知域的应用配置为事件与收件箱记录提供模型身份，让通知传输和查询共用同一注册范围。"""

    name = "srv.notifications"
    label = "veriq_notifications"
