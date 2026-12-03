"""设备应用登记 Runtime 实例、登记申请、工作区绑定和授权记录，供当前设备身份校验读取。"""

from django.apps import AppConfig


class DevicesConfig(AppConfig):
    """设备模型的注册入口提供稳定的应用标签，使凭据代际、绑定和授权仍由设备域统一管理。"""

    name = "srv.devices"
    label = "veriq_devices"
