"""报告应用登记离线导入、上传和制品的持久化映射，为报告接口及物理清理保留明确的数据所有者。"""

from django.apps import AppConfig


class ReportsConfig(AppConfig):
    """报告模型使用此应用标签以供查找，上传记录及制品的生命周期由报告域的持久化边界接管。"""

    name = "srv.reports"
    label = "veriq_reports"
