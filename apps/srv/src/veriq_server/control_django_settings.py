"""控制面 ASGI 进程设置，业务会话和数据库仍由控制面服务接管。"""

from secrets import token_hex

ROOT_URLCONF = __name__
SECRET_KEY = token_hex(32)
ALLOWED_HOSTS = ["*"]
DATA_UPLOAD_MAX_MEMORY_SIZE = None
INSTALLED_APPS: list[str] = []
MIDDLEWARE: list[str] = []
urlpatterns: list[object] = []
DATABASES: dict[str, dict[str, object]] = {"default": {}}
USE_TZ = False
TIME_ZONE = "UTC"
REST_FRAMEWORK: dict[str, object] = {"UNAUTHENTICATED_USER": None}
