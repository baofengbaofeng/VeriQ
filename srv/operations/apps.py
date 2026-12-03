"""安装与运维应用登记站点安装状态及审计记录，供运维接口读取当前实例身份和已提交的操作事实。"""

from django.apps import AppConfig


class OperationsConfig(AppConfig):
    """运维模型通过独立应用标签定位安装状态与审计两类表，供站点初始化和运行审计使用同一映射。"""

    name = "srv.operations"
    label = "veriq_operations"
