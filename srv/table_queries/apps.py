"""共享查询应用登记临时表的上下文及行值，使各业务域能通过已有工作副本和分页协议复用查询。"""

from django.apps import AppConfig


class TableQueriesConfig(AppConfig):
    """临时查询模型使用独立标签标识工作副本状态，各业务接口仍负责决定当前调用者的数据范围。"""

    name = "srv.table_queries"
    label = "veriq_table_queries"
