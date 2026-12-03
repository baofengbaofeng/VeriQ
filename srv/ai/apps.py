"""模型接入应用登记供应商与结构化生成记录，供配置接口和工作区生成历史读取现有数据库表。"""

from django.apps import AppConfig


class AiConfig(AppConfig):
    """生成请求及模型供应商的注册入口，把配置和费用记录归属模型域并与会话任务的模型分开。"""

    name = "srv.ai"
    label = "veriq_ai"
