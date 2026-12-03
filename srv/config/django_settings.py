"""集中声明控制面 ASGI 进程和 Django 应用的设置，业务会话与数据库连接仍由控制面服务按安装接管。"""

from secrets import token_hex

ROOT_URLCONF = __name__
SECRET_KEY = token_hex(32)
ALLOWED_HOSTS = ["*"]
DATA_UPLOAD_MAX_MEMORY_SIZE = None
INSTALLED_APPS = [
    "srv.accounts.apps.AccountsConfig",
    "srv.agent.apps.AgentConfig",
    "srv.ai.apps.AiConfig",
    "srv.bundles.apps.BundlesConfig",
    "srv.credentials.apps.CredentialsConfig",
    "srv.table_queries.apps.TableQueriesConfig",
    "srv.devices.apps.DevicesConfig",
    "srv.execution.apps.ExecutionConfig",
    "srv.mcp_api.apps.McpApiConfig",
    "srv.migrations.apps.PhysicalSchemaConfig",
    "srv.notifications.apps.NotificationsConfig",
    "srv.operations.apps.OperationsConfig",
    "srv.reports.apps.ReportsConfig",
    "srv.resources.apps.ResourcesConfig",
    "srv.workspaces.apps.WorkspacesConfig",
]
MIDDLEWARE: list[str] = []
urlpatterns: list[object] = []
DATABASES: dict[str, dict[str, object]] = {"default": {}}
USE_TZ = False
TIME_ZONE = "UTC"
REST_FRAMEWORK: dict[str, object] = {"UNAUTHENTICATED_USER": None}
