"""执行应用登记计划、Run、作业、尝试和租约，持久化映射为调度、容量和执行回执提供现有表。"""

from django.apps import AppConfig


class ExecutionConfig(AppConfig):
    """执行模型通过此标签绑定应用身份，作业阶段、尝试和租约仍由执行域的领域事务统一推进。"""

    name = "srv.execution"
    label = "veriq_execution"
