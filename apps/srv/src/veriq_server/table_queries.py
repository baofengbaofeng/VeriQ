"""临时表格的私有工作副本保存在共享数据库中，服务节点切换不改变行身份、版本和授权边界。"""

from datetime import datetime
from typing import Any

from sqlalchemy import BigInteger, ForeignKey, Index, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.dialects.mysql import DATETIME, MEDIUMTEXT
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base, uuid_type


class TableQuery(Base):
    """上下文绑定员工和工作区，只保存未提交的查询工作副本，独立修订号不改变资源草稿或发布状态。"""

    __tablename__ = "veriq_table_queries"
    __table_args__ = (Index("ix_table_query_expiry", "expires_at", "business_id"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), index=True
    )
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    kind: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    revision: Mapped[int] = mapped_column(BigInteger)
    byte_count: Mapped[int] = mapped_column(BigInteger)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class TableQueryRow(Base):
    """查询按原始顺序分页并返回稳定记录标识，单独的搜索投影确保 SQL 可在取页前匹配整个工作副本。"""

    __tablename__ = "veriq_table_query_rows"
    __table_args__ = (UniqueConstraint("query_id", "position"),)
    query_id: Mapped[str] = mapped_column(
        uuid_type,
        ForeignKey("veriq_table_queries.business_id", ondelete="CASCADE"),
        primary_key=True,
    )
    row_id: Mapped[str] = mapped_column(String(160, collation="utf8mb4_bin"), primary_key=True)
    position: Mapped[int] = mapped_column(Integer)
    value: Mapped[Any] = mapped_column(JSON)
    search_text: Mapped[str] = mapped_column(Text().with_variant(MEDIUMTEXT(), "mysql"))
