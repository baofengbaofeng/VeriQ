"""提供与 MySQL DATETIME 及公开时间格式对齐的 UTC 时间。"""

from datetime import UTC, datetime


def now() -> datetime:
    """返回去掉 tzinfo 的 UTC 墙钟时间，与 DATETIME(fsp=6) 列及 stamp() 序列化约定严格对齐。"""
    return datetime.now(UTC).replace(tzinfo=None)


def stamp(value: datetime) -> str:
    """将 naive UTC 时间格式化为微秒精度 ISO8601 并追加 Z 后缀，供 API 与邮件过期时间展示使用。"""
    return value.isoformat(timespec="microseconds") + "Z"
