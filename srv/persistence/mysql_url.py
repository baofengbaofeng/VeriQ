"""统一解析 MySQL 连接地址，使应用驱动、维护工具和审计补传使用相同的数据库身份及连接参数。"""

from dataclasses import dataclass, field
from urllib.parse import parse_qsl, unquote, urlsplit


@dataclass(frozen=True, slots=True)
class MySQLAddress:
    """分开保存已解码的数据库标识、凭据和驱动参数，诊断对象显示时隐藏密码及可能敏感的选项。"""

    host: str
    port: int
    database: str
    username: str
    password: str = field(repr=False)
    query: dict[str, str] = field(repr=False)


def _has_control_character(value: str) -> bool:
    """识别地址中的 ASCII 控制字符，避免标准 URL 分割器清理原始字符后误接受歧义连接目标。"""
    return any(ord(char) < 32 or ord(char) == 127 for char in value)


def parse_mysql_url(value: str) -> MySQLAddress:
    """校验标准 MySQL URL 的库名、端口和单值选项，错误只描述格式以保护连接凭据及证书路径。"""
    if not value.startswith("mysql://") or _has_control_character(value):
        raise ValueError("Invalid MySQL connection URL")
    try:
        parsed = urlsplit(value)
        port = parsed.port
        values = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
        database = unquote(parsed.path.removeprefix("/"), errors="strict")
        username = unquote(parsed.username or "", errors="strict")
        password = unquote(parsed.password or "", errors="strict")
    except ValueError:
        raise ValueError("Invalid MySQL connection URL") from None
    if (
        parsed.fragment
        or not database
        or "/" in database
        or port == 0
        or _has_control_character(database)
    ):
        raise ValueError("Invalid MySQL connection URL")
    options = dict(values)
    if len(options) != len(values):
        raise ValueError("Duplicate MySQL connection options are unsupported")
    return MySQLAddress(parsed.hostname or "", port or 3306, database, username, password, options)


def mysql_option_flag(value: str) -> bool:
    """把连接地址的布尔选项解释为明确值，拒绝未知拼写以避免 TLS 或 Unicode 意外采用其他含义。"""
    normalized = value.strip().lower()
    if normalized in {"true", "yes", "y", "on", "1"}:
        return True
    if normalized in {"false", "no", "n", "off", "0"}:
        return False
    raise ValueError("Invalid boolean MySQL connection option")
