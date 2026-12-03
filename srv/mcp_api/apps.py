"""The model tool protocol app registers records between Web approval and original authorization.

Current employee decisions and later original-authorization application read them.
"""

from django.apps import AppConfig


class McpApiConfig(AppConfig):
    """The approval model locates frozen digests and decision records by its app label.

    Employee pages and MCP authorization recheck the same approval through it.
    """

    name = "srv.mcp_api"
    label = "veriq_mcp_api"
