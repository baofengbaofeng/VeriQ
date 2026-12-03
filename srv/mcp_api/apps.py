"""模型工具协议应用登记网页审批与原授权之间的记录，供当前员工决定及原始授权后续应用读取。"""

from django.apps import AppConfig


class McpApiConfig(AppConfig):
    """审批模型通过独立应用标签定位冻结摘要和决定记录，员工页面与 MCP 授权据此复核同一审批。"""

    name = "srv.mcp_api"
    label = "veriq_mcp_api"
