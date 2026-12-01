"""SQLAlchemy 模型与异步引擎：所有表以 veriq_ 为前缀，Workspace 作为资源与授权边界，会话隔离级别为 READ COMMITTED。

uuid/hash 列使用 ascii_bin 校对，邮箱用 utf8mb4_0900_as_ci；复合外键强制同 Workspace 引用不可跨租户。
Job/Attempt/容量与发布围栏相关约束在表级 CheckConstraint 固化，防止服务层遗漏破坏不变量。
Database 隐藏连接参数并启用 pool_pre_ping，连接时固定 UTC 时区。"""

import asyncio
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from logging import WARNING
from typing import Any, cast

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    ForeignKey,
    event,
    func,
    select,
    Integer,
    String,
    Text,
    Table,
    UniqueConstraint,
    ForeignKeyConstraint,
    BigInteger,
    JSON,
    Index,
    or_,
    text,
    update,
)
from sqlalchemy.dialects.mysql import DATETIME, LONGBLOB
from sqlalchemy.engine import Dialect, Engine, ExecutionContext
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, declared_attr, mapped_column, validates
from sqlalchemy.pool import ConnectionPoolEntry

from .log import log
from .logging_context import new_trace, use_trace
from .outbound import outbound
from .provider_url import public_provider_config
from .settings import Settings
from .audit_context import use_audit_actor
from . import audit_writes as _audit_writes  # noqa: F401
from .optional_relations import register_optional_indexes, register_relations
from .optional_values import (
    ABSENT_TIME,
    add_presence_checks,
    optional_value,
    presence_flag,
    stored_value,
)
from .schema_standard import standard_table


async def database_time(session: AsyncSession) -> datetime:
    """以同一事务中的 MySQL UTC 微秒时间判断租约和调度期限，保证各节点在有效期边界上使用同一时钟。"""
    return cast(datetime, (await session.execute(select(func.utc_timestamp(6)))).scalar_one())


class Base(DeclarativeBase):
    """全部 ORM 模型的声明式基类，集中注册元数据，供 Alembic 迁移脚本与异步引擎共享同一套表定义。表前缀统一为 veriq_。
    Base 实现于

    apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    @classmethod
    def __table_cls__(cls, *args: Any, **kwargs: Any) -> Any:
        """构造规范的物理表；原有业务唯一键继续作为 ORM identity，而非数据库主键。"""
        return add_presence_checks(standard_table(*args, **kwargs))

    @declared_attr.directive
    def __mapper_args__(cls) -> dict[str, Any]:
        """保持 Session.get 的业务身份，数据库行号只用于物理存储。"""
        table = cast(Table, cls.__table__)
        return {"primary_key": [table.c[key] for key in table.info["business_identity"]]}


uuid_type = String(36, collation="ascii_bin")
hash_type = String(64, collation="ascii_bin")
SESSION_ACTIVITY_INTERVAL = timedelta(minutes=1)
_SESSION_ACTIVITY_LIMIT = 64


class Installation(Base):
    """安装单例行记录是否已初始化以及 setup 密钥摘要；开局与依赖安装护栏的突变必须 FOR UPDATE 该行。该行 id 恒为 1。
    Installation 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    __tablename__ = "veriq_installation"
    id: Mapped[int] = mapped_column("singleton_key", Integer, primary_key=True)
    initialized: Mapped[bool] = mapped_column(Boolean, default=False)
    setup_secret_hash_value: Mapped[str] = stored_value("setup_secret_hash", hash_type, "")
    has_setup_secret_hash: Mapped[bool] = presence_flag()
    setup_secret_hash = optional_value("setup_secret_hash", "")
    file_volume_id_value: Mapped[str] = stored_value("file_volume_id", String(36), "")
    has_file_volume_id: Mapped[bool] = presence_flag()
    file_volume_id = optional_value("file_volume_id", "")


class User(Base):
    """控制面用户账号：唯一邮箱（大小写不敏感）、Argon2 口令哈希、禁用标记与系统管理员标志。邮箱唯一索引防重复注册。
    邮箱唯一索引防止重复注册。User 实现于

    apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    __tablename__ = "veriq_users"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    email: Mapped[str] = mapped_column(String(254, collation="utf8mb4_0900_as_ci"), unique=True)
    display_name: Mapped[str] = mapped_column(String(160))
    password_hash: Mapped[str] = mapped_column(String(255, collation="ascii_bin"))
    disabled: Mapped[bool] = mapped_column(Boolean, default=False)
    system_admin: Mapped[bool] = mapped_column(Boolean, default=False)
    oauth_revoked_before_value: Mapped[datetime] = stored_value(
        "oauth_revoked_before", DATETIME(fsp=6), ABSENT_TIME
    )
    has_oauth_revoked_before: Mapped[bool] = presence_flag()
    oauth_revoked_before = optional_value("oauth_revoked_before", ABSENT_TIME)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class UserSession(Base):
    """会话保存认证摘要、固定到期时间和可空展示元数据，浏览器与系统只保存有限分类及可选数字版本，活动时间不参与授权。
    密码变更或撤销继续通过删除会话行使 Cookie 失效；原始验证令牌、请求地址及客户端标识不进入此表。
    """

    __tablename__ = "veriq_user_sessions"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), index=True
    )
    token_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    browser_value: Mapped[str] = stored_value("browser", String(16, collation="ascii_bin"), "")
    has_browser: Mapped[bool] = presence_flag()
    browser = optional_value("browser", "")
    operating_system_value: Mapped[str] = stored_value(
        "operating_system", String(16, collation="ascii_bin"), ""
    )
    has_operating_system: Mapped[bool] = presence_flag()
    operating_system = optional_value("operating_system", "")
    browser_version_value: Mapped[str] = stored_value(
        "browser_version", String(32, collation="ascii_bin"), ""
    )
    has_browser_version: Mapped[bool] = presence_flag()
    browser_version = optional_value("browser_version", "")
    operating_system_version_value: Mapped[str] = stored_value(
        "operating_system_version", String(32, collation="ascii_bin"), ""
    )
    has_operating_system_version: Mapped[bool] = presence_flag()
    operating_system_version = optional_value("operating_system_version", "")
    last_active_at_value: Mapped[datetime] = stored_value(
        "last_active_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_last_active_at: Mapped[bool] = presence_flag()
    last_active_at = optional_value("last_active_at", ABSENT_TIME)


class OAuthGrant(Base):
    """授权家族只保留指纹、归属与撤销墓碑，删除员工会话后同一家族仍不能借新访问令牌重新取得权限。"""

    __tablename__ = "veriq_oauth_grants"
    key: Mapped[str] = mapped_column(hash_type, primary_key=True)
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), index=True
    )
    session_id: Mapped[str] = mapped_column(uuid_type, unique=True)
    authenticated_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)


class UserToken(Base):
    """密码重置一次性令牌只存哈希与过期/消费标记；新签发清空同用户旧令牌以保证链接互斥。consumed 标记防二次使用。
    consumed 标记防止令牌二次使用。
    UserToken 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    __tablename__ = "veriq_user_tokens"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), index=True
    )
    token_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    # 旧令牌保留空值；新签发以数据库 UTC 记录，邮件冷却不依赖各 API 节点墙钟或内存。
    issued_at_value: Mapped[datetime] = stored_value("issued_at", DATETIME(fsp=6), ABSENT_TIME)
    has_issued_at: Mapped[bool] = presence_flag()
    issued_at = optional_value("issued_at", ABSENT_TIME)
    consumed: Mapped[bool] = mapped_column(Boolean, default=False)


class AuditLog(Base):
    """安全审计追加日志可绑定 actor、target 与 Workspace，随业务事务提交失败则回滚。不承载业务补偿逻辑。AuditLog
    必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_audit_logs"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    actor_id_value: Mapped[str] = stored_value("actor_id", uuid_type, "")
    has_actor_id: Mapped[bool] = presence_flag()
    actor_id = optional_value("actor_id", "")
    target_id_value: Mapped[str] = stored_value("target_id", uuid_type, "")
    has_target_id: Mapped[bool] = presence_flag()
    target_id = optional_value("target_id", "")
    workspace_id_value: Mapped[str] = stored_value("workspace_id", uuid_type, "", index=True)
    has_workspace_id: Mapped[bool] = presence_flag()
    workspace_id = optional_value("workspace_id", "")
    source_version_id_value: Mapped[str] = stored_value("source_version_id", uuid_type, "")
    has_source_version_id: Mapped[bool] = presence_flag()
    source_version_id = optional_value("source_version_id", "")
    action: Mapped[str] = mapped_column(String(80, collation="ascii_bin"))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class Workspace(Base):
    """租户 Workspace 持有稳定 ascii key、显示名与归档标记，是资源与授权的根边界。归档后仍保留历史只读。
    归档后历史数据仍可只读保留。Workspace 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_workspaces"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"), unique=True)
    name: Mapped[str] = mapped_column(String(160))
    archived: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class McpOperation(Base):
    """审批记录以工作区、员工、授权家族、工具和请求标识去重，冻结输入与应用回执随业务事务持久化。"""

    __tablename__ = "veriq_mcp_operations"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "employee_id",
            "grant_key",
            "tool_name",
            "client_request_id",
            name="uq_mcp_operation_request",
        ),
        CheckConstraint(
            "status IN ('PENDING_APPROVAL','APPROVED','APPLIED','REJECTED','EXPIRED','STALE')",
            name="ck_mcp_operation_status",
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    employee_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    # MCP 授权指纹覆盖 issuer、subject、grant 和 client，刷新同一授权后仍可访问。
    grant_key: Mapped[str] = mapped_column(hash_type)
    tool_name: Mapped[str] = mapped_column(String(128, collation="ascii_bin"))
    operation_name: Mapped[str] = mapped_column(String(128, collation="ascii_bin"))
    contract_version: Mapped[int] = mapped_column(Integer)
    client_request_id: Mapped[str] = mapped_column(uuid_type)
    input_hash: Mapped[str] = mapped_column(hash_type)
    payload_hash: Mapped[str] = mapped_column(hash_type)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(20, collation="ascii_bin"))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    decided_at_value: Mapped[datetime] = stored_value("decided_at", DATETIME(fsp=6), ABSENT_TIME)
    has_decided_at: Mapped[bool] = presence_flag()
    decided_at = optional_value("decided_at", ABSENT_TIME)
    applied_at_value: Mapped[datetime] = stored_value("applied_at", DATETIME(fsp=6), ABSENT_TIME)
    has_applied_at: Mapped[bool] = presence_flag()
    applied_at = optional_value("applied_at", ABSENT_TIME)
    receipt: Mapped[dict[str, Any] | None] = mapped_column(JSON)


class WorkspaceMember(Base):
    """Workspace 成员关系以复合主键携带角色与状态，授权查询以此表为真源。status 区分邀请中与生效。status
    区分邀请中与已生效成员。WorkspaceMember 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_workspace_members"
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), primary_key=True, index=True
    )
    role: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
    status: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))


class WorkspaceInvite(Base):
    """成员邀请以 token_hash 唯一，含过期、消费与吊销标志，防止重复接受。revoked 与 consumed 互不复活。WorkspaceInvite
    必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_workspace_invites"
    __table_args__ = (UniqueConstraint("token_hash"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), index=True
    )
    email: Mapped[str] = mapped_column(String(254, collation="utf8mb4_0900_as_ci"))
    role: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
    token_hash: Mapped[str] = mapped_column(hash_type)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    consumed: Mapped[bool] = mapped_column(Boolean, default=False)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class NotificationEvent(Base):
    """同一业务对象的同种状态转换只记录一次，事件在原事务中保存最小摘要和指向原对象的标识供收件箱投影。"""

    __tablename__ = "veriq_notification_events"
    __table_args__ = (
        UniqueConstraint("workspace_id", "kind", "subject_id", name="uq_notification_event"),
        CheckConstraint(
            "kind IN ('WORKSPACE_INVITED', 'AGENT_REPLY', 'RUN_STARTED', 'RUN_FINISHED')",
            name="ck_notification_event_kind",
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    kind: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    subject_id: Mapped[str] = mapped_column(uuid_type)
    occurred_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    payload: Mapped[dict[str, Any]] = mapped_column(JSON)


class NotificationInboxState(Base):
    """每个账户单独保存最近投递位置和变更版本，已读只推进变更版本，新投递同时取得未使用过的顺序号。"""

    __tablename__ = "veriq_notification_inbox_states"
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(BigInteger, server_default=text("0"))
    sequence: Mapped[int] = mapped_column(BigInteger, server_default=text("0"))


class Notification(Base):
    """通知由事件和接收账号唯一确定，尚未分配顺序的 Agent 回复等待展示确认或到期投递，两种终态互斥。"""

    __tablename__ = "veriq_notifications"
    __table_args__ = (
        UniqueConstraint("event_id", "user_id", name="uq_notification_recipient"),
        Index("ix_notification_due", "sequence", "suppressed_at", "deliver_at", "business_id"),
        CheckConstraint(
            "(has_sequence = 0 OR has_suppressed_at = 0) AND (has_read_at = 0 OR has_sequence = 1)",
            name="ck_notification_delivery",
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    event_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_notification_events.business_id")
    )
    user_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    sequence_value: Mapped[int] = stored_value("sequence", BigInteger, 0)
    has_sequence: Mapped[bool] = presence_flag()
    sequence = optional_value("sequence", 0)
    deliver_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    read_at_value: Mapped[datetime] = stored_value("read_at", DATETIME(fsp=6), ABSENT_TIME)
    has_read_at: Mapped[bool] = presence_flag()
    read_at = optional_value("read_at", ABSENT_TIME)
    suppressed_at_value: Mapped[datetime] = stored_value(
        "suppressed_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_suppressed_at: Mapped[bool] = presence_flag()
    suppressed_at = optional_value("suppressed_at", ABSENT_TIME)


def instrument_database(engine: Engine) -> None:
    """在引擎执行边界记录连接及游标操作结果，覆盖对象映射刷新和原始语句，日志不包含语句正文或参数。"""
    methods = {
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "REPLACE",
        "WITH",
        "SHOW",
        "SET",
        "CREATE",
        "ALTER",
        "DROP",
    }

    def fields(statement: str, context: ExecutionContext) -> dict[str, str]:
        operation = statement.lstrip()[:16].split(None, 1)
        method = operation[0].upper() if operation else ""
        result = {"method_name": method if method in methods else "OTHER"}
        # 语句内省仅用于补充已知表名，提取失败时忽略这项可选元数据，避免诊断逻辑阻断数据库实际操作。
        with suppress(Exception):
            compiled = context.compiled
            clause = compiled.statement if compiled is not None else None
            table = getattr(clause, "table", None)
            if table is None:
                descriptions = getattr(clause, "column_descriptions", ())
                entity = descriptions[0].get("entity") if descriptions else None
                table = getattr(entity, "__table__", None)
            table_name = getattr(table, "name", None)
            if isinstance(table_name, str) and table_name in Base.metadata.tables:
                result["table"] = table_name
        return result

    @event.listens_for(engine, "do_connect")
    def connect(
        dialect: Dialect, record: ConnectionPoolEntry, args: list[Any], params: dict[str, Any]
    ) -> Any:
        with outbound("mysql", "database.connect", method_name="CONNECT"):
            return dialect.connect(*args, **params)

    @event.listens_for(engine, "do_execute")
    def execute(cursor: Any, statement: str, parameters: Any, context: ExecutionContext) -> bool:
        with outbound("mysql", "database.execute", **fields(statement, context)):
            context.dialect.do_execute(cursor, statement, parameters, context)
        return True

    @event.listens_for(engine, "do_executemany")
    def execute_many(
        cursor: Any, statement: str, parameters: Any, context: ExecutionContext
    ) -> bool:
        with outbound("mysql", "database.execute", **fields(statement, context)):
            context.dialect.do_executemany(cursor, statement, parameters, context)
        return True

    @event.listens_for(engine, "do_execute_no_params")
    def execute_no_params(cursor: Any, statement: str, context: ExecutionContext) -> bool:
        with outbound("mysql", "database.execute", **fields(statement, context)):
            context.dialect.do_execute_no_params(cursor, statement, context)
        return True


class Database:
    """异步引擎与会话工厂：READ COMMITTED、utf8mb4、UTC，并 hide_parameters 防日志泄密。Database 实现于

    apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    def __init__(self, settings: Settings):
        """根据 Settings 创建隐藏 SQL 参数的异步引擎，以及 expire_on_commit=False 的会话工厂供请求复用。__init__ 实现于

        apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
        """
        self.engine = create_async_engine(
            settings.database_url.get_secret_value(),
            isolation_level="READ COMMITTED",
            pool_pre_ping=True,
            connect_args={
                "charset": "utf8mb4",
                "init_command": "SET time_zone = '+00:00', foreign_key_checks = 1",
            },
            hide_parameters=True,
        )
        instrument_database(self.engine.sync_engine)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        # 共用连接池；只在分页请求事务内启用可重复读，使授权、匹配总数和当前页使用同一快照。
        self.page_sessions = async_sessionmaker(
            self.engine.execution_options(isolation_level="REPEATABLE READ"), expire_on_commit=False
        )
        self._pending_activity: dict[str, datetime] = {}
        self._activity_writer: asyncio.Task[None] | None = None
        self._closing = False

    def record_session_activity(self, session_id: str, observed_at: datetime) -> None:
        """成功请求只将观察值加入有限队列，按会话合并重复记录，避免活动统计争占多个请求的数据库连接。

        身份认证和业务请求不等待写入；队列达到上限时暂缓登记新项，后续已认证请求仍会补充过期的活动记录。
        """
        if self._closing:
            return
        previous = self._pending_activity.get(session_id)
        if previous is not None:
            self._pending_activity[session_id] = max(previous, observed_at)
        elif len(self._pending_activity) < _SESSION_ACTIVITY_LIMIT:
            self._pending_activity[session_id] = observed_at
        if self._activity_writer is None and self._pending_activity:
            with use_trace(new_trace()), use_audit_actor("SYSTEM:SESSION_ACTIVITY"):
                self._activity_writer = asyncio.create_task(self._write_session_activity())

    async def _write_session_activity(self) -> None:
        """写入量限制为每个会话每分钟一次，由数据库判断时间门槛，跨进程乱序观察不会倒退或延长会话。

        独立事务只更新仍在有效期内的既有行，不创建记录；单个写入故障只丢弃该观察值，其他业务请求正常完成。
        """
        try:
            while self._pending_activity:
                session_id = next(iter(self._pending_activity))
                observed = self._pending_activity.pop(session_id)
                try:
                    async with self.sessions.begin() as session:
                        await session.execute(
                            update(UserSession)
                            .where(
                                UserSession.id == session_id,
                                UserSession.expires_at > datetime.now(UTC).replace(tzinfo=None),
                                or_(
                                    UserSession.has_last_active_at.is_not(True),
                                    UserSession.last_active_at
                                    <= observed - SESSION_ACTIVITY_INTERVAL,
                                ),
                            )
                            .values(last_active_at=observed)
                        )
                except SQLAlchemyError:
                    log("_undef", "accounts.session_activity_failed", level=WARNING)
        finally:
            self._activity_writer = None

    async def close(self) -> None:
        """先关闭活动登记并取消正在执行的可选写入，再释放连接池，避免关闭后由后台任务重新建立数据库连接。"""
        self._closing = True
        self._pending_activity.clear()
        if writer := self._activity_writer:
            writer.cancel()
            try:
                await writer
            except asyncio.CancelledError:
                pass
        await self.engine.dispose()


# 不可变源码、内容与校验溯源均归属既有 Workspace，查询与外键不得跨租户拼接。
class Resource(Base):
    """Workspace 内资源头：kind+key 唯一，跟踪状态与 latest_version_id 发布指针。跨 Workspace 查询必须失败。Resource
    必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_resources"
    __table_args__ = (
        UniqueConstraint("workspace_id", "kind", "key"),
        UniqueConstraint("workspace_id", "business_id"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    kind: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"))
    name: Mapped[str] = mapped_column(String(160))
    status: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
    latest_version_id_value: Mapped[str] = stored_value("latest_version_id", uuid_type, "")
    has_latest_version_id: Mapped[bool] = presence_flag()
    latest_version_id = optional_value("latest_version_id", "")
    creation_request_hash_value: Mapped[str] = stored_value(
        "creation_request_hash", String(64, collation="ascii_bin"), ""
    )
    has_creation_request_hash: Mapped[bool] = presence_flag()
    creation_request_hash = optional_value("creation_request_hash", "")


class ResourceDraft(Base):
    """可编辑草稿以 revision 乐观锁保护 document_json，发布时冻结为不可变版本。更新必须比对 revision。ResourceDraft
    必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_resource_drafts"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "resource_id"],
            ["veriq_resources.workspace_id", "veriq_resources.business_id"],
        ),
    )
    resource_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    revision: Mapped[int] = mapped_column(BigInteger)
    document_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    updated_by: Mapped[str] = mapped_column(
        "last_editor_user_id", uuid_type, ForeignKey("veriq_users.business_id")
    )
    updated_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class ResourceVersion(Base):
    """不可变已发布版本绑定草稿修订、哈希、引擎与校验回执，禁止就地改写历史。version_no 在资源内递增。version_no
    在同一资源内单调递增。ResourceVersion 必须坚持 Workspace

    归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_resource_versions"
    __table_args__ = (
        UniqueConstraint("resource_id", "version_no"),
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("resource_id", "draft_revision"),
        ForeignKeyConstraint(
            ["workspace_id", "resource_id"],
            ["veriq_resources.workspace_id", "veriq_resources.business_id"],
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    resource_id: Mapped[str] = mapped_column(uuid_type)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    kind: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    version_no: Mapped[int] = mapped_column(Integer)
    draft_revision: Mapped[int] = mapped_column(BigInteger)
    document_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    sha256: Mapped[str] = mapped_column(hash_type)
    source_hash: Mapped[str] = mapped_column(hash_type)
    engine_version: Mapped[str] = mapped_column(String(80, collation="ascii_bin"))
    receipt_id: Mapped[str] = mapped_column(uuid_type)
    published_by: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    published_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class ResourceDependency(Base):
    """同 Workspace 版本依赖边两侧外键均带 workspace_id，阻断跨租户引用。依赖版本必须同租户。依赖版本必须与引用方同租户
    。ResourceDependency 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_resource_dependencies"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "version_id"],
            ["veriq_resource_versions.workspace_id", "veriq_resource_versions.business_id"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "dependency_version_id"],
            ["veriq_resource_versions.workspace_id", "veriq_resource_versions.business_id"],
        ),
    )
    workspace_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    version_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    dependency_version_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)


class Artifact(Base):
    """按 Workspace+sha256 内容寻址产物，可 INLINE/外部后端，含 incarnation 与过期删除戳。Artifact 必须坚持 Workspace
    归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_artifacts"
    __table_args__ = (Index("ix_veriq_artifact_retention", "workspace_id", "created_at", "sha256"),)
    created_at: Mapped[datetime] = mapped_column(
        DATETIME(fsp=6), server_default=text("CURRENT_TIMESTAMP(6)")
    )
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    sha256: Mapped[str] = mapped_column(hash_type, primary_key=True)
    content_value: Mapped[bytes] = stored_value("content", LONGBLOB, b"")
    has_content: Mapped[bool] = presence_flag()
    content = optional_value("content", b"")
    size_bytes: Mapped[int] = mapped_column(Integer)
    media_type: Mapped[str] = mapped_column(String(80, collation="ascii_bin"))
    storage_backend: Mapped[str] = mapped_column(
        String(16), default="INLINE", server_default="INLINE"
    )
    storage_incarnation_value: Mapped[str] = stored_value("storage_incarnation", uuid_type, "")
    has_storage_incarnation: Mapped[bool] = presence_flag()
    storage_incarnation = optional_value("storage_incarnation", "")
    expired_at_value: Mapped[datetime] = stored_value("expired_at", DATETIME(fsp=6), ABSENT_TIME)
    has_expired_at: Mapped[bool] = presence_flag()
    expired_at = optional_value("expired_at", ABSENT_TIME)
    deleted_at_value: Mapped[datetime] = stored_value("deleted_at", DATETIME(fsp=6), ABSENT_TIME)
    has_deleted_at: Mapped[bool] = presence_flag()
    deleted_at = optional_value("deleted_at", ABSENT_TIME)


class ArtifactDeletion(Base):
    """待物理删除队列记录后端与 incarnation，供维护任务幂等清理外部对象。deleted_at 空表示仍待清理。deleted_at
    为空表示仍待物理清理。
    ArtifactDeletion 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_artifact_deletions"
    __table_args__ = (Index("ix_artifact_delete_pending", "workspace_id", "deleted_at"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    sha256: Mapped[str] = mapped_column(hash_type)
    storage_backend: Mapped[str] = mapped_column(String(16))
    storage_incarnation_value: Mapped[str] = stored_value("storage_incarnation", uuid_type, "")
    has_storage_incarnation: Mapped[bool] = presence_flag()
    storage_incarnation = optional_value("storage_incarnation", "")
    deleted_at_value: Mapped[datetime] = stored_value("deleted_at", DATETIME(fsp=6), ABSENT_TIME)
    has_deleted_at: Mapped[bool] = presence_flag()
    deleted_at = optional_value("deleted_at", ABSENT_TIME)


class ArtifactPublication(Base):
    """发布围栏 PENDING/COMMITTED/RETIRED，在线上传与离线上传所有者互斥。CheckConstraint
    固化所有者互斥。ArtifactPublication 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_artifact_publications"
    __table_args__ = (
        Index("ix_artifact_publication_pending", "workspace_id", "state", "business_id"),
        CheckConstraint("state IN ('PENDING','COMMITTED','RETIRED')", name="ck_publication_state"),
        CheckConstraint(
            "(has_upload_id = 0) <> (has_offline_upload_id = 0)", name="ck_publication_owner"
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    sha256: Mapped[str] = mapped_column(hash_type)
    storage_backend: Mapped[str] = mapped_column(String(16))
    upload_id_value: Mapped[str] = stored_value("upload_id", uuid_type, "")
    has_upload_id: Mapped[bool] = presence_flag()
    upload_id = optional_value("upload_id", "")
    offline_upload_id_value: Mapped[str] = stored_value("offline_upload_id", uuid_type, "")
    has_offline_upload_id: Mapped[bool] = presence_flag()
    offline_upload_id = optional_value("offline_upload_id", "")
    state: Mapped[str] = mapped_column(String(16), default="PENDING")


class Job(Base):
    """执行任务 TEST/VALIDATE/CLEANUP，含 fencing fence、重试上限≤1 与主体外键约束。active_attempt_id 指向当前尝试。
    Job 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_jobs"
    __table_args__ = (
        UniqueConstraint("workspace_id", "business_id"),
        Index("ix_veriq_job_claim", "workspace_id", "state", "created_at", "business_id"),
        Index("ix_job_server_compile_queue", "kind", "state", "created_at", "business_id"),
        Index("ix_job_server_compile_slots", "state", "server_compile_expires_at", "workspace_id"),
        CheckConstraint(
            "has_server_compilation_id = 0 OR (kind = 'VALIDATE' AND has_active_attempt_id = 0)",
            name="ck_job_server_compile_origin",
        ),
        CheckConstraint(
            "has_server_compile_expires_at = 0 OR (has_server_compilation_id = 1 AND state = 'RUNNING')",
            name="ck_job_server_compile_lease",
        ),
        CheckConstraint(
            "kind <> 'TEST' OR subject_id = case_execution_id", name="ck_job_case_subject"
        ),
        CheckConstraint(
            "kind <> 'CLEANUP' OR (has_maintenance_id = 1 AND subject_id = maintenance_id "
            "AND has_origin_attempt_id = 1)",
            name="ck_job_cleanup_subject",
        ),
        CheckConstraint("kind IN ('TEST','VALIDATE','CLEANUP')", name="ck_job_kind"),
        CheckConstraint("max_retries >= 0 AND max_retries <= 1", name="ck_job_retry_bound"),
        CheckConstraint(
            "(kind = 'TEST' AND has_run_id = 1 AND has_case_execution_id = 1) OR "
            "(kind <> 'TEST' AND has_run_id = 0 AND has_case_execution_id = 0)",
            name="ck_job_subject",
        ),
        ForeignKeyConstraint(
            ["workspace_id", "snapshot_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "manifest_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    kind: Mapped[str] = mapped_column(String(16, collation="ascii_bin"))
    subject_id: Mapped[str] = mapped_column(uuid_type)
    state: Mapped[str] = mapped_column(String(24, collation="ascii_bin"), index=True)
    snapshot_hash: Mapped[str] = mapped_column(hash_type)
    manifest_hash: Mapped[str] = mapped_column(hash_type)
    validation_key_value: Mapped[str] = stored_value("validation_key", hash_type, "")
    has_validation_key: Mapped[bool] = presence_flag()
    validation_key = optional_value("validation_key", "")
    required_capabilities: Mapped[dict[str, Any]] = mapped_column(JSON)
    active_attempt_id_value: Mapped[str] = stored_value("active_attempt_id", uuid_type, "")
    has_active_attempt_id: Mapped[bool] = presence_flag()
    active_attempt_id = optional_value("active_attempt_id", "")
    # 服务端编译的围栏独立于设备租约，完成后保留同一标识作为回执来源，作业终态不保留活动期限。
    server_compilation_id_value: Mapped[str] = stored_value("server_compilation_id", uuid_type, "")
    has_server_compilation_id: Mapped[bool] = presence_flag()
    server_compilation_id = optional_value("server_compilation_id", "")
    server_compile_expires_at_value: Mapped[datetime] = stored_value(
        "server_compile_expires_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_server_compile_expires_at: Mapped[bool] = presence_flag()
    server_compile_expires_at = optional_value("server_compile_expires_at", ABSENT_TIME)
    server_compile_preferred_node_value: Mapped[str] = stored_value(
        "server_compile_preferred_node", uuid_type, ""
    )
    has_server_compile_preferred_node: Mapped[bool] = presence_flag()
    server_compile_preferred_node = optional_value("server_compile_preferred_node", "")
    server_compile_preferred_until_value: Mapped[datetime] = stored_value(
        "server_compile_preferred_until", DATETIME(fsp=6), ABSENT_TIME
    )
    has_server_compile_preferred_until: Mapped[bool] = presence_flag()
    server_compile_preferred_until = optional_value("server_compile_preferred_until", ABSENT_TIME)
    server_compile_result: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    run_id_value: Mapped[str] = stored_value("run_id", uuid_type, "")
    has_run_id: Mapped[bool] = presence_flag()
    run_id = optional_value("run_id", "")
    case_execution_id_value: Mapped[str] = stored_value("case_execution_id", uuid_type, "")
    has_case_execution_id: Mapped[bool] = presence_flag()
    case_execution_id = optional_value("case_execution_id", "")
    requested_runtime_id_value: Mapped[str] = stored_value("requested_runtime_id", uuid_type, "")
    has_requested_runtime_id: Mapped[bool] = presence_flag()
    requested_runtime_id = optional_value("requested_runtime_id", "")
    requested_location_value: Mapped[str] = stored_value(
        "requested_location", String(24, collation="ascii_bin"), ""
    )
    has_requested_location: Mapped[bool] = presence_flag()
    requested_location = optional_value("requested_location", "")
    requester_service_token_id_value: Mapped[str] = stored_value(
        "requester_service_token_id", uuid_type, ""
    )
    has_requester_service_token_id: Mapped[bool] = presence_flag()
    requester_service_token_id = optional_value("requester_service_token_id", "")
    origin_attempt_id_value: Mapped[str] = stored_value("origin_attempt_id", uuid_type, "")
    has_origin_attempt_id: Mapped[bool] = presence_flag()
    origin_attempt_id = optional_value("origin_attempt_id", "")
    maintenance_id_value: Mapped[str] = stored_value("maintenance_id", uuid_type, "")
    has_maintenance_id: Mapped[bool] = presence_flag()
    maintenance_id = optional_value("maintenance_id", "")
    outcome_value: Mapped[str] = stored_value("outcome", String(24, collation="ascii_bin"), "")
    has_outcome: Mapped[bool] = presence_flag()
    outcome = optional_value("outcome", "")
    wait_reason_value: Mapped[str] = stored_value(
        "wait_reason", String(24, collation="ascii_bin"), ""
    )
    has_wait_reason: Mapped[bool] = presence_flag()
    wait_reason = optional_value("wait_reason", "")
    max_retries: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    fence: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    created_by: Mapped[str] = mapped_column(
        "initiator_user_id", uuid_type, ForeignKey("veriq_users.business_id")
    )
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class ValidationReceipt(Base):
    """校验回执将真实编译产物绑定资源修订和作业，每条记录只对应服务端编译或既有 Runtime 尝试之一。
    作业唯一约束和双来源外键阻止重复、错配或跨 Workspace 的回执写入。
    """

    __tablename__ = "veriq_validation_receipts"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "resource_id"],
            ["veriq_resources.workspace_id", "veriq_resources.business_id"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "job_id"], ["veriq_jobs.workspace_id", "veriq_jobs.business_id"]
        ),
        ForeignKeyConstraint(
            ["workspace_id", "compiled_bundle_sha256"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        UniqueConstraint("job_id"),
        CheckConstraint(
            "(has_server_compilation_id = 0 AND has_runtime_id = 1 AND has_attempt_id = 1) OR "
            "(has_server_compilation_id = 1 AND has_runtime_id = 0 AND has_attempt_id = 0)",
            name="ck_validation_provenance",
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    resource_id: Mapped[str] = mapped_column(uuid_type)
    job_id: Mapped[str] = mapped_column(uuid_type)
    revision: Mapped[int] = mapped_column(BigInteger)
    source_hash: Mapped[str] = mapped_column(hash_type)
    engine_version: Mapped[str] = mapped_column(String(80, collation="ascii_bin"))
    compiled_bundle_sha256: Mapped[str] = mapped_column(hash_type)
    runtime_id_value: Mapped[str] = stored_value("runtime_id", uuid_type, "")
    has_runtime_id: Mapped[bool] = presence_flag()
    runtime_id = optional_value("runtime_id", "")
    attempt_id_value: Mapped[str] = stored_value("attempt_id", uuid_type, "")
    has_attempt_id: Mapped[bool] = presence_flag()
    attempt_id = optional_value("attempt_id", "")
    server_compilation_id_value: Mapped[str] = stored_value("server_compilation_id", uuid_type, "")
    has_server_compilation_id: Mapped[bool] = presence_flag()
    server_compilation_id = optional_value("server_compilation_id", "")
    compiler_trust: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    validated_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class SecretRef(Base):
    """Workspace 密钥引用名只存 key；密文与身份白名单在 SecretVersion。不在此表存放任何密文字节。
    本表不存放任何密文字节内容。SecretRef 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。SecretRef 触及凭证材料：管理面不得回传明文，日志与审计只能保留摘要或引用标识。
    """

    __tablename__ = "veriq_secret_refs"
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class SecretVersion(Base):
    """密钥不可变版本：主密钥封装密文、允许身份列表与吊销标记，解析须版本钉死。revoked 后不可再被解析投递。revoked
    后不可再被解析或投递。SecretVersion 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。SecretVersion 触及凭证材料：管理面不得回传明文，日志与审计只能保留摘要或引用标识。
    """

    __tablename__ = "veriq_secret_versions"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "secret_ref"],
            ["veriq_secret_refs.workspace_id", "veriq_secret_refs.key"],
        ),
        UniqueConstraint("workspace_id", "business_id"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    secret_ref: Mapped[str] = mapped_column(String(160, collation="ascii_bin"))
    key_id: Mapped[str] = mapped_column(String(80, collation="ascii_bin"))
    nonce: Mapped[bytes] = mapped_column(LONGBLOB)
    ciphertext: Mapped[bytes] = mapped_column(LONGBLOB)
    allowed_identity_ids: Mapped[list[str]] = mapped_column(JSON)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class AuthAdapterVersion(Base):
    """认证适配器不可变版本含内容哈希与配置 JSON，可吊销但不可改历史字节。content_hash 用于快照钉死。content_hash
    用于执行快照钉死。AuthAdapterVersion 必须坚持 Workspace

    归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_auth_adapter_versions"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), index=True
    )
    content_hash: Mapped[str] = mapped_column(hash_type)
    configuration: Mapped[dict[str, Any]] = mapped_column(JSON)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class Runtime(Base):
    """执行设备 Runtime：用户或服务账号二选一所有者，含信任状态、位置与能力。trust_status 影响正式门禁资格。Runtime
    实现于

    apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，勿假设通用成功默认值。
    """

    __tablename__ = "veriq_runtimes"
    __table_args__ = (
        CheckConstraint(
            "(has_owner_user_id = 0) <> (has_owner_service_account_id = 0)",
            name="ck_runtime_one_owner",
        ),
    )
    owner_service_account_id_value: Mapped[str] = stored_value(
        "owner_service_account_id", uuid_type, ""
    )
    has_owner_service_account_id: Mapped[bool] = presence_flag()
    owner_service_account_id = optional_value("owner_service_account_id", "")
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    owner_user_id_value: Mapped[str] = stored_value("owner_user_id", uuid_type, "")
    has_owner_user_id: Mapped[bool] = presence_flag()
    owner_user_id = optional_value("owner_user_id", "")
    name: Mapped[str] = mapped_column(String(160))
    location: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    trust_status: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    capabilities: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    last_seen_at_value: Mapped[datetime] = stored_value(
        "last_seen_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_last_seen_at: Mapped[bool] = presence_flag()
    last_seen_at = optional_value("last_seen_at", ABSENT_TIME)


class RuntimeBinding(Base):
    """Runtime 与 Workspace 绑定：共享范围、凭据投递许可与激活状态。active=false 立即切断派发。RuntimeBinding 必须坚持
    Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_runtime_bindings"
    runtime_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_runtimes.business_id"), primary_key=True
    )
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    shared_with_workspace: Mapped[bool] = mapped_column(Boolean, default=False)
    allow_credential_delivery: Mapped[bool] = mapped_column(Boolean, default=False)
    active: Mapped[bool] = mapped_column(Boolean, default=False)


class RuntimeGrant(Base):
    """私有 Runtime 显式共享给 Workspace 内具名用户的授权行，非全员默认开放。授权变更需管理权限。
    变更共享授权需要管理工作区权限。RuntimeGrant 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_runtime_grants"
    __table_args__ = (
        ForeignKeyConstraint(
            ["runtime_id", "workspace_id"],
            ["veriq_runtime_bindings.runtime_id", "veriq_runtime_bindings.workspace_id"],
        ),
    )
    runtime_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    user_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_users.business_id"), primary_key=True
    )


class RuntimeEnrollment(Base):
    """人机注册请求仅存审批码与轮询密钥哈希，短窗过期不可复活，明文不落库。审批与轮询密钥职责分离。
    审批码与轮询密钥职责严格分离。
    RuntimeEnrollment 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    __tablename__ = "veriq_runtime_enrollments"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    user_code_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    device_code_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    last_polled_at_value: Mapped[datetime] = stored_value(
        "last_polled_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_last_polled_at: Mapped[bool] = presence_flag()
    last_polled_at = optional_value("last_polled_at", ABSENT_TIME)
    request_hash: Mapped[str] = mapped_column(hash_type, index=True)
    name: Mapped[str] = mapped_column(String(160))
    capabilities: Mapped[dict[str, Any]] = mapped_column(JSON)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    runtime_id_value: Mapped[str] = stored_value("runtime_id", uuid_type, "")
    has_runtime_id: Mapped[bool] = presence_flag()
    runtime_id = optional_value("runtime_id", "")
    consumed: Mapped[bool] = mapped_column(Boolean, default=False)


class RuntimeToken(Base):
    """设备凭证代际以哈希存当前/候选轮换令牌，配合 fencing 防旧代重放。轮换候选未确认前不覆盖当前。
    轮换候选未确认前不覆盖当前令牌。RuntimeToken 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_runtime_tokens"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    runtime_id: Mapped[str] = mapped_column(uuid_type)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    __table_args__ = (
        ForeignKeyConstraint(
            ["runtime_id", "workspace_id"],
            ["veriq_runtime_bindings.runtime_id", "veriq_runtime_bindings.workspace_id"],
        ),
    )
    token_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    rotation_request_id_value: Mapped[str] = stored_value("rotation_request_id", uuid_type, "")
    has_rotation_request_id: Mapped[bool] = presence_flag()
    rotation_request_id = optional_value("rotation_request_id", "")
    successor_hash_value: Mapped[str] = stored_value("successor_hash", hash_type, "")
    has_successor_hash: Mapped[bool] = presence_flag()
    successor_hash = optional_value("successor_hash", "")


class ServiceAccount(Base):
    """Workspace 服务账号用于无人值守 Runtime 注册与维护触发，禁用后令牌失效。名称仅在 Workspace
    内有意义。ServiceAccount 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_service_accounts"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), index=True
    )
    name: Mapped[str] = mapped_column(String(160))
    disabled: Mapped[bool] = mapped_column(Boolean, default=False)
    created_by: Mapped[str] = mapped_column(
        "initiator_user_id", uuid_type, ForeignKey("veriq_users.business_id")
    )
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class ServiceToken(Base):
    """服务账号令牌只存哈希可吊销，供 /internal 维护与 service enroll 消费。吊销立即拒绝后续 Bearer。
    ServiceToken 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    __tablename__ = "veriq_service_tokens"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    service_account_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_service_accounts.business_id"), index=True
    )
    token_hash: Mapped[str] = mapped_column(hash_type, unique=True)
    purpose: Mapped[str] = mapped_column(String(40, collation="ascii_bin"))
    operation_scopes: Mapped[list[str] | None] = mapped_column(JSON)
    plan_scopes: Mapped[list[str] | None] = mapped_column(JSON)
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    consumed_at_value: Mapped[datetime] = stored_value("consumed_at", DATETIME(fsp=6), ABSENT_TIME)
    has_consumed_at: Mapped[bool] = presence_flag()
    consumed_at = optional_value("consumed_at", ABSENT_TIME)
    revoked_at_value: Mapped[datetime] = stored_value("revoked_at", DATETIME(fsp=6), ABSENT_TIME)
    has_revoked_at: Mapped[bool] = presence_flag()
    revoked_at = optional_value("revoked_at", ABSENT_TIME)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class ExecutionPlan(Base):
    """执行计划保存经授权的已发布资源选择与并发修订号，每次触发独立冻结配置并递增计划内序号，归档保留历史关联而不允许继
    续派发新任务或扩大服务令牌权限。
    """

    __tablename__ = "veriq_execution_plans"
    __table_args__ = (UniqueConstraint("workspace_id", "business_id"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    name: Mapped[str] = mapped_column(String(160))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    next_sequence: Mapped[int] = mapped_column(Integer, default=0)
    archived: Mapped[bool] = mapped_column(Boolean, default=False)
    selection: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_by: Mapped[str] = mapped_column(
        "initiator_user_id", uuid_type, ForeignKey("veriq_users.business_id")
    )
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class Run(Base):
    """一次套件/用例执行批次：幂等键绑定意图，状态机受 30 分钟预算与取消约束。idempotency_key 防重复创建。Run 必须坚持
    Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_runs"
    __table_args__ = (
        CheckConstraint(
            "has_plan_id = has_plan_revision AND has_plan_id = has_plan_sequence",
            name="ck_run_plan_parts",
        ),
        ForeignKeyConstraint(
            ["workspace_id", "snapshot_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("workspace_id", "idempotency_key"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    created_by: Mapped[str] = mapped_column(
        "initiator_user_id", uuid_type, ForeignKey("veriq_users.business_id")
    )
    plan_id_value: Mapped[str] = stored_value("plan_id", uuid_type, "")
    has_plan_id: Mapped[bool] = presence_flag()
    plan_id = optional_value("plan_id", "")
    plan_revision_value: Mapped[int] = stored_value("plan_revision", Integer, 0)
    has_plan_revision: Mapped[bool] = presence_flag()
    plan_revision = optional_value("plan_revision", 0)
    plan_sequence_value: Mapped[int] = stored_value("plan_sequence", Integer, 0)
    has_plan_sequence: Mapped[bool] = presence_flag()
    plan_sequence = optional_value("plan_sequence", 0)
    requester_service_token_id_value: Mapped[str] = stored_value(
        "requester_service_token_id", uuid_type, ""
    )
    has_requester_service_token_id: Mapped[bool] = presence_flag()
    requester_service_token_id = optional_value("requester_service_token_id", "")
    idempotency_key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"))
    request_hash: Mapped[str] = mapped_column(hash_type)
    trigger_kind: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    reason_code_value: Mapped[str] = stored_value(
        "reason_code", String(80, collation="ascii_bin"), ""
    )
    has_reason_code: Mapped[bool] = presence_flag()
    reason_code = optional_value("reason_code", "")
    source: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    state: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    outcome_value: Mapped[str] = stored_value("outcome", String(24, collation="ascii_bin"), "")
    has_outcome: Mapped[bool] = presence_flag()
    outcome = optional_value("outcome", "")
    snapshot_hash: Mapped[str] = mapped_column(hash_type)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class CaseExecution(Base):
    """Run 内单用例执行：绑定发布或冻结草稿版本，并聚合 Attempt 结果与门禁。与 Job.subject 外键对齐。CaseExecution
    必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_case_executions"
    __table_args__ = (
        UniqueConstraint("workspace_id", "run_id", "business_id"),
        ForeignKeyConstraint(
            ["workspace_id", "source_snapshot_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        CheckConstraint(
            "(has_published_case_version_id = 0) <> (has_candidate_version_id = 0)",
            name="ck_case_source_kind",
        ),
        CheckConstraint(
            "case_version_id = IF(has_published_case_version_id, published_case_version_id, candidate_version_id)",
            name="ck_case_source_identity",
        ),
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("run_id", "variant_key"),
        ForeignKeyConstraint(
            ["workspace_id", "run_id"], ["veriq_runs.workspace_id", "veriq_runs.business_id"]
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    run_id: Mapped[str] = mapped_column(uuid_type)
    case_version_id: Mapped[str] = mapped_column(uuid_type)
    published_case_version_id_value: Mapped[str] = stored_value(
        "published_case_version_id", uuid_type, ""
    )
    has_published_case_version_id: Mapped[bool] = presence_flag()
    published_case_version_id = optional_value("published_case_version_id", "")
    candidate_version_id_value: Mapped[str] = stored_value("candidate_version_id", uuid_type, "")
    has_candidate_version_id: Mapped[bool] = presence_flag()
    candidate_version_id = optional_value("candidate_version_id", "")
    source_snapshot_hash: Mapped[str] = mapped_column(hash_type)
    variant_key: Mapped[str] = mapped_column(hash_type)
    provenance: Mapped[dict[str, Any]] = mapped_column(JSON)
    state: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    outcome_value: Mapped[str] = stored_value("outcome", String(24, collation="ascii_bin"), "")
    has_outcome: Mapped[bool] = presence_flag()
    outcome = optional_value("outcome", "")


class Attempt(Base):
    """Job 一次领取尝试：租约、围栏、阶段与容量；过期或未知进程失权威并隔离容量。lease_token 仅存哈希。lease_token
    仅以哈希形式持久化。Attempt 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_attempts"
    __table_args__ = (
        Index(
            "ix_veriq_attempt_expiry", "workspace_id", "phase", "lease_expires_at", "business_id"
        ),
        UniqueConstraint("workspace_id", "business_id", "runtime_id"),
        ForeignKeyConstraint(
            ["workspace_id", "snapshot_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        ForeignKeyConstraint(
            ["workspace_id", "manifest_hash"],
            ["veriq_artifacts.workspace_id", "veriq_artifacts.sha256"],
        ),
        CheckConstraint(
            "fencing_token >= 1 AND fencing_token <= 9007199254740991", name="ck_attempt_fence"
        ),
        CheckConstraint(
            "phase IN ('LEASED','PREPARING','RUNNING','CLEANING','FINALIZING','FINISHED')",
            name="ck_attempt_phase",
        ),
        CheckConstraint(
            "capacity_state IN ('HELD','QUARANTINED','RELEASED')", name="ck_attempt_capacity_state"
        ),
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("job_id", "attempt_no"),
        UniqueConstraint("workspace_id", "job_id", "business_id"),
        UniqueConstraint("workspace_id", "job_id", "business_id", "runtime_id"),
        ForeignKeyConstraint(
            ["workspace_id", "job_id"], ["veriq_jobs.workspace_id", "veriq_jobs.business_id"]
        ),
        ForeignKeyConstraint(
            ["runtime_id", "workspace_id"],
            ["veriq_runtime_bindings.runtime_id", "veriq_runtime_bindings.workspace_id"],
        ),
        CheckConstraint("attempt_no >= 1 AND attempt_no <= 2", name="ck_attempt_retry_bound"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    job_id: Mapped[str] = mapped_column(uuid_type)
    runtime_id: Mapped[str] = mapped_column(uuid_type)
    attempt_no: Mapped[int] = mapped_column(Integer)
    snapshot_hash: Mapped[str] = mapped_column(hash_type)
    manifest_hash: Mapped[str] = mapped_column(hash_type)
    lease_token_hash: Mapped[str] = mapped_column(hash_type)
    fencing_token: Mapped[int] = mapped_column(BigInteger)
    lease_expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    activated_at_value: Mapped[datetime] = stored_value(
        "activated_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_activated_at: Mapped[bool] = presence_flag()
    activated_at = optional_value("activated_at", ABSENT_TIME)
    phase: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    outcome_value: Mapped[str] = stored_value("outcome", String(24, collation="ascii_bin"), "")
    has_outcome: Mapped[bool] = presence_flag()
    outcome = optional_value("outcome", "")
    capacity_state: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))
    facts: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    execution_provenance: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    finished_at_value: Mapped[datetime] = stored_value("finished_at", DATETIME(fsp=6), ABSENT_TIME)
    has_finished_at: Mapped[bool] = presence_flag()
    finished_at = optional_value("finished_at", ABSENT_TIME)
    finish_hash_value: Mapped[str] = stored_value("finish_hash", hash_type, "")
    has_finish_hash: Mapped[bool] = presence_flag()
    finish_hash = optional_value("finish_hash", "")
    finish_receipt: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    last_sequence: Mapped[int] = mapped_column(BigInteger, default=0)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class CapacityPool(Base):
    """命名容量池 claim 时固定顺序加锁增减 used；默认全局浏览器 4、Workspace 2。used 不得超过 limit。
    CapacityPool 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
    勿假设通用成功默认值。
    """

    __tablename__ = "veriq_capacity_pools"
    key: Mapped[str] = mapped_column(String(240, collation="ascii_bin"), primary_key=True)
    limit: Mapped[int] = mapped_column(Integer)
    used: Mapped[int] = mapped_column(Integer, default=0)
    __table_args__ = (CheckConstraint("used >= 0 AND used <= `limit`", name="ck_capacity_bound"),)


class ResourceLease(Base):
    """Attempt 容量占用行 HELD/QUARANTINED/RELEASED，释放时必须回退 pool.used。隔离态不回退 used
    直至调和。ResourceLease 路径涉及租约或 fencing：过期、

    错配令牌或不属于本设备的占用必须失败关闭而非降级继续。ResourceLease 必须坚持 Workspace 归属与成员授权，
    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_resource_leases"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "attempt_id"],
            ["veriq_attempts.workspace_id", "veriq_attempts.business_id"],
        ),
    )
    attempt_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    pool_key: Mapped[str] = mapped_column(
        String(240, collation="ascii_bin"), ForeignKey("veriq_capacity_pools.key"), primary_key=True
    )
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    state: Mapped[str] = mapped_column(String(24, collation="ascii_bin"))


class ClaimReceipt(Base):
    """领取回执记录 Runtime 成功 claim Job 的事实，支撑审计与重复领取诊断。与 fence 递增一起审计。与 fencingToken
    递增一并审计。ClaimReceipt 必须坚持 Workspace

    归属与成员授权，嵌套资源引用不得跨空间隐式放行。ClaimReceipt 的领取/竞争语义依赖数据库锁或原子更新，
    禁止先读计数再无锁启动执行。
    """

    __tablename__ = "veriq_claim_receipts"
    __table_args__ = (
        Index("ix_veriq_claim_idle", "runtime_id", "attempt_id"),
        Index("ix_veriq_claim_expiry", "workspace_id", "created_at"),
        ForeignKeyConstraint(
            ["runtime_id", "workspace_id"],
            ["veriq_runtime_bindings.runtime_id", "veriq_runtime_bindings.workspace_id"],
        ),
    )
    runtime_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    client_request_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    request_hash: Mapped[str] = mapped_column(hash_type)
    attempt_id_value: Mapped[str] = stored_value("attempt_id", uuid_type, "")
    has_attempt_id: Mapped[bool] = presence_flag()
    attempt_id = optional_value("attempt_id", "")
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class AttemptEvent(Base):
    """执行事件流条目须在有效租约与围栏校验后按序追加，供报告只读消费。序号冲突拒绝写入。序号冲突时拒绝写入事件；
    AttemptEvent 的查询与外键均不得跨租户拼接。
    AttemptEvent 必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_attempt_events"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "attempt_id"],
            ["veriq_attempts.workspace_id", "veriq_attempts.business_id"],
        ),
    )
    attempt_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    sequence: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    event_hash: Mapped[str] = mapped_column(hash_type)
    document: Mapped[dict[str, Any]] = mapped_column(JSON)


class AttemptUpload(Base):
    """在线证据上传会话分块写入并与 publication 围栏联动，提交前对报告不可见。完成后才提交 publication。AttemptUpload
    必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_attempt_uploads"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "attempt_id"],
            ["veriq_attempts.workspace_id", "veriq_attempts.business_id"],
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    attempt_id: Mapped[str] = mapped_column(uuid_type, index=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    sha256: Mapped[str] = mapped_column(hash_type)
    size_bytes: Mapped[int] = mapped_column(Integer)
    metadata_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    content: Mapped[bytes] = mapped_column(LONGBLOB, default=bytes)
    expired_at_value: Mapped[datetime] = stored_value("expired_at", DATETIME(fsp=6), ABSENT_TIME)
    has_expired_at: Mapped[bool] = presence_flag()
    expired_at = optional_value("expired_at", ABSENT_TIME)
    complete: Mapped[bool] = mapped_column(Boolean, default=False)


class MaintenanceReceipt(Base):
    """幂等维护触发回执以 key 绑定操作，清理 Job 以其标识为 subject_id。相同 key 重放同一回执。相同 key
    重放返回同一回执。MaintenanceReceipt 必须坚持 Workspace

    归属与成员授权，嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_maintenance_receipts"
    __table_args__ = (UniqueConstraint("workspace_id", "business_id"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    idempotency_key: Mapped[str] = mapped_column(
        String(160, collation="ascii_bin"), primary_key=True
    )
    request_hash: Mapped[str] = mapped_column(hash_type)
    receipt: Mapped[dict[str, Any]] = mapped_column(JSON)


class AiProvider(Base):
    """Workspace AI 提供方限制允许 base URL、密钥引用与预算；测试可不依赖真实模型。密钥经主密钥封装存放。AiProvider
    必须坚持 Workspace 归属与成员授权，嵌套资源引用不得跨空间隐式放行。

    AiProvider 属于 AI 辅助路径：无有效 Provider 时不得假装成功，模型输出不得自动发布为正式资产。
    """

    __tablename__ = "veriq_ai_providers"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), index=True
    )
    revision: Mapped[int] = mapped_column(Integer)
    config: Mapped[dict[str, Any]] = mapped_column(JSON)
    public_base_url_value: Mapped[str] = stored_value("public_base_url", String(2048), "")
    has_public_base_url: Mapped[bool] = presence_flag()
    public_base_url = optional_value("public_base_url", "")
    enabled: Mapped[bool] = mapped_column(Boolean)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    key_id: Mapped[str] = mapped_column(String(80))
    key_version: Mapped[str] = mapped_column(uuid_type)
    nonce: Mapped[bytes] = mapped_column(LONGBLOB)
    ciphertext: Mapped[bytes] = mapped_column(LONGBLOB)

    @validates("config")
    def project_base_url(self, _key: str, config: dict[str, Any]) -> dict[str, Any]:
        """写入配置时同步用于搜索的公开值；即使历史配置含凭据，计数和结果也只匹配 DTO 展示文字。"""
        self.public_base_url = public_provider_config(config).get("baseURL")
        return config


class AiGeneration(Base):
    """AI 生成草稿含预览/失败/人工审核状态机，模型输出永不自动发布为资源版本。审核通过才可进入草稿编辑。
    审核通过后才可进入草稿编辑流。AiGeneration 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。AiGeneration 属于 AI 辅助路径：无有效 Provider 时不得假装成功，
    模型输出不得自动发布为正式资产。
    """

    __tablename__ = "veriq_ai_generations"
    __table_args__ = (
        UniqueConstraint("workspace_id", "request_id", name="uq_ai_request"),
        Index("ix_ai_history", "workspace_id", "created_at", "business_id"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    provider_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_ai_providers.business_id")
    )
    actor_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    request_id: Mapped[str] = mapped_column(uuid_type)
    request_hash: Mapped[str] = mapped_column(hash_type)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    month: Mapped[str] = mapped_column(String(7))
    status: Mapped[str] = mapped_column(String(20))
    purpose: Mapped[str] = mapped_column(String(24))
    reserved_micros: Mapped[int] = mapped_column(BigInteger)
    cost_micros_value: Mapped[int] = stored_value("cost_micros", BigInteger, 0)
    has_cost_micros: Mapped[bool] = presence_flag()
    cost_micros = optional_value("cost_micros", 0)
    data: Mapped[dict[str, Any]] = mapped_column(JSON)


class AgentSettings(Base):
    """每个工作区仅存两个可空的供应商引用，未设置专用引用时继承默认值，连接信息仍由供应商记录管理。

    配置和供应商的修改由同一安装锁排序；软删除供应商保留引用，以区分失效选择和从未选择。
    """

    __tablename__ = "veriq_agent_settings"
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), primary_key=True
    )
    default_provider_id_value: Mapped[str] = stored_value("default_provider_id", uuid_type, "")
    has_default_provider_id: Mapped[bool] = presence_flag()
    default_provider_id = optional_value("default_provider_id", "")
    agent_provider_id_value: Mapped[str] = stored_value("agent_provider_id", uuid_type, "")
    has_agent_provider_id: Mapped[bool] = presence_flag()
    agent_provider_id = optional_value("agent_provider_id", "")


class AgentSession(Base):
    """会话归属同时绑定工作区和创建员工，活跃与归档列表使用同一索引按时间及标识扫描，归档保留轮次记录。

    员工离开工作区后保留历史归属，但后续读写仍需要有效工作区成员身份。
    """

    __tablename__ = "veriq_agent_sessions"
    __table_args__ = (
        Index(
            "ix_agent_session_history",
            "workspace_id",
            "user_id",
            "archived",
            "created_at",
            "business_id",
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    user_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    title: Mapped[str] = mapped_column(String(160))
    title_locked: Mapped[bool] = mapped_column(Boolean, server_default=text("1"))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    archived: Mapped[bool] = mapped_column(Boolean, default=False)


class AgentTurn(Base):
    """单轮文本和结构化提议只属于会话，重试身份、调用代际和冻结供应商修订作为独立事实持久化以防混淆。

    服务应在同一事务保存业务结果和回执，否则未完成的轮次无权证明计划变更或运行存在。
    请求标识仅在单个会话内唯一；分页历史无需遍历工作区的其它员工或普通生成记录。
    """

    __tablename__ = "veriq_agent_turns"
    __table_args__ = (
        UniqueConstraint("session_id", "request_id", name="uq_agent_turn_request"),
        Index("ix_agent_turn_history", "session_id", "created_at", "business_id"),
        CheckConstraint(
            "status IN ('RUNNING', 'COMPLETED', 'FAILED')", name="ck_agent_turn_status"
        ),
        CheckConstraint(
            "(has_provider_id = 0) = (has_provider_revision = 0)", name="ck_agent_turn_provider"
        ),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    session_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_agent_sessions.business_id")
    )
    request_id: Mapped[str] = mapped_column(uuid_type)
    attempt_id_value: Mapped[str] = stored_value("attempt_id", uuid_type, "")
    has_attempt_id: Mapped[bool] = presence_flag()
    attempt_id = optional_value("attempt_id", "")
    provider_id_value: Mapped[str] = stored_value("provider_id", uuid_type, "")
    has_provider_id: Mapped[bool] = presence_flag()
    provider_id = optional_value("provider_id", "")
    provider_revision_value: Mapped[int] = stored_value("provider_revision", Integer, 0)
    has_provider_revision: Mapped[bool] = presence_flag()
    provider_revision = optional_value("provider_revision", 0)
    related_run_id_value: Mapped[str] = stored_value("related_run_id", uuid_type, "")
    has_related_run_id: Mapped[bool] = presence_flag()
    related_run_id = optional_value("related_run_id", "")
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    text: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(12, collation="ascii_bin"))
    reply: Mapped[str | None] = mapped_column(Text)
    error_code_value: Mapped[str] = stored_value(
        "error_code", String(80, collation="ascii_bin"), ""
    )
    has_error_code: Mapped[bool] = presence_flag()
    error_code = optional_value("error_code", "")
    proposal: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    receipt: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    thinking: Mapped[str | None] = mapped_column(Text)
    reasoning_summary: Mapped[str | None] = mapped_column(Text)
    steps: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON(none_as_null=True))
    attachments: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON(none_as_null=True))
    attachment_fingerprint_value: Mapped[str] = stored_value(
        "attachment_fingerprint", hash_type, ""
    )
    has_attachment_fingerprint: Mapped[bool] = presence_flag()
    attachment_fingerprint = optional_value("attachment_fingerprint", "")
    delegation_mode_value: Mapped[str] = stored_value(
        "delegation_mode", String(8, collation="ascii_bin"), ""
    )
    has_delegation_mode: Mapped[bool] = presence_flag()
    delegation_mode = optional_value("delegation_mode", "")
    workspace_capability_value: Mapped[str] = stored_value(
        "workspace_capability", String(32, collation="ascii_bin"), ""
    )
    has_workspace_capability: Mapped[bool] = presence_flag()
    workspace_capability = optional_value("workspace_capability", "")


class AgentFormReceipt(Base):
    """领域事务的私有回执关联来源轮次，只保存操作类型、实体标识和可选修订号，不保存用户填写的表单内容。"""

    __tablename__ = "veriq_agent_form_receipts"
    __table_args__ = (Index("ix_agent_form_history", "turn_id", "created_at", "business_id"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    turn_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_agent_turns.business_id"))
    action: Mapped[str] = mapped_column(String(64, collation="ascii_bin"))
    target_id: Mapped[str] = mapped_column(uuid_type)
    revision_value: Mapped[int] = stored_value("revision", BigInteger, 0)
    has_revision: Mapped[bool] = presence_flag()
    revision = optional_value("revision", 0)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class AgentTask(Base):
    """私有会话的后台任务独立于对话轮次及被跟踪的运行，通过稳定意图、下次检查时间和当前权限恢复进度。"""

    __tablename__ = "veriq_agent_tasks"
    __table_args__ = (
        UniqueConstraint("session_id", "request_id", "mode", name="uq_agent_task_request"),
        Index("ix_agent_task_session", "session_id", "created_at", "business_id"),
        Index("ix_agent_task_due", "next_check_at", "business_id"),
        Index("ix_agent_task_usage", "analysis_attempt_id"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    session_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_agent_sessions.business_id")
    )
    run_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_runs.business_id"))
    request_id: Mapped[str] = mapped_column(String(48, collation="ascii_bin"))
    mode: Mapped[str] = mapped_column(String(6, collation="ascii_bin"))
    state: Mapped[str] = mapped_column(String(12, collation="ascii_bin"))
    error_code_value: Mapped[str] = stored_value(
        "error_code", String(80, collation="ascii_bin"), ""
    )
    has_error_code: Mapped[bool] = presence_flag()
    error_code = optional_value("error_code", "")
    analysis_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    analysis_attempt_id_value: Mapped[str] = stored_value("analysis_attempt_id", uuid_type, "")
    has_analysis_attempt_id: Mapped[bool] = presence_flag()
    analysis_attempt_id = optional_value("analysis_attempt_id", "")
    analysis: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    next_check_at_value: Mapped[datetime] = stored_value(
        "next_check_at", DATETIME(fsp=6), ABSENT_TIME
    )
    has_next_check_at: Mapped[bool] = presence_flag()
    next_check_at = optional_value("next_check_at", ABSENT_TIME)


class Bundle(Base):
    """离线导出包元数据含清单哈希、过期与签名信息；字节由导出流水线组装签名。下载需 Workspace 授权。下载接口必须校验
    Workspace 授权。Bundle 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_bundles"
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_workspaces.business_id"), index=True
    )
    exported_by: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    manifest_hash: Mapped[str] = mapped_column(hash_type)
    archive_hash: Mapped[str] = mapped_column(hash_type)
    snapshot_hash: Mapped[str] = mapped_column(hash_type)
    signature: Mapped[bytes] = mapped_column(LONGBLOB)
    contains_draft: Mapped[bool] = mapped_column(Boolean, default=False)
    validation_status: Mapped[str] = mapped_column(String(20))
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class BundleExport(Base):
    """导出幂等预订用 Idempotency-Key 绑定 Workspace 与请求指纹，同键可安全重放。并发导出受信号量限制。BundleExport
    必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_bundle_exports"
    __table_args__ = (UniqueConstraint("workspace_id", "idempotency_key"),)
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    idempotency_key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"))
    actor_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    request_hash: Mapped[str] = mapped_column(hash_type)
    state: Mapped[str] = mapped_column(String(16))
    bundle_id_value: Mapped[str] = stored_value("bundle_id", uuid_type, "")
    has_bundle_id: Mapped[bool] = presence_flag()
    bundle_id = optional_value("bundle_id", "")
    authority: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class OfflineImport(Base):
    """离线结果导入头：幂等键与清单哈希，来源固定 OFFLINE_IMPORT，重复返回既有回执。不提升非正式结果门禁。
    导入不提升非正式结果的正式门禁。OfflineImport 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。OfflineImport 处理导入或离线回传时需保持幂等键与来源标识，重复提交不得制造双份业务副
    作用。
    """

    __tablename__ = "veriq_offline_imports"
    __table_args__ = (
        UniqueConstraint("workspace_id", "bundle_id", "local_run_id"),
        UniqueConstraint("workspace_id", "business_id"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    bundle_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_bundles.business_id"))
    local_run_id: Mapped[str] = mapped_column(uuid_type)
    actor_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    run_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_runs.business_id"))
    request_hash: Mapped[str] = mapped_column(hash_type)
    declared: Mapped[dict[str, Any]] = mapped_column(JSON)
    verified: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))


class OfflineImportKey(Base):
    """导入幂等键登记确保同 Workspace 键不被不同清单或主体悄悄复用覆盖。键与主体一并固化。键与导入主体一并固化登记。
    OfflineImportKey 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。OfflineImportKey 处理导入或离线回传时需保持幂等键与来源标识，
    重复提交不得制造双份业务副作用。
    """

    __tablename__ = "veriq_offline_import_keys"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "import_id"],
            ["veriq_offline_imports.workspace_id", "veriq_offline_imports.business_id"],
        ),
    )
    workspace_id: Mapped[str] = mapped_column(uuid_type, primary_key=True)
    key: Mapped[str] = mapped_column(String(160, collation="ascii_bin"), primary_key=True)
    import_id: Mapped[str] = mapped_column(uuid_type)
    actor_id: Mapped[str] = mapped_column(uuid_type)
    request_hash: Mapped[str] = mapped_column(hash_type)


class OfflineAttempt(Base):
    """导入生成的离线 Attempt 投影供报告只读；变体缺失时正式门禁保持未通过。不参与在线领取状态机。
    不参与在线领取与租约状态机。OfflineAttempt 必须坚持 Workspace 归属与成员授权，

    嵌套资源引用不得跨空间隐式放行。
    """

    __tablename__ = "veriq_offline_attempts"
    __table_args__ = (
        ForeignKeyConstraint(
            ["workspace_id", "import_id"],
            ["veriq_offline_imports.workspace_id", "veriq_offline_imports.business_id"],
        ),
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("case_execution_id", "attempt_no"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type)
    import_id: Mapped[str] = mapped_column(uuid_type)
    case_execution_id: Mapped[str] = mapped_column(
        uuid_type, ForeignKey("veriq_case_executions.business_id")
    )
    local_attempt_id: Mapped[str] = mapped_column(uuid_type)
    attempt_no: Mapped[int] = mapped_column(Integer)
    outcome: Mapped[str] = mapped_column(String(24))
    facts: Mapped[dict[str, Any]] = mapped_column(JSON)
    document: Mapped[dict[str, Any]] = mapped_column(JSON)

    @property
    def last_sequence(self) -> int:
        """从离线 Attempt 文档读取 lastSequence 整型字段，供事件流与报告对齐导入侧已经写入的最大事件序号值。
        last_sequence 实现于 apps/srv/src/veriq_server/db.py：请按该符号的输入校验、错误码与调用方契约阅读，
        勿假设通用成功默认值。
        """
        return int(self.document["lastSequence"])


class OfflineImportUpload(Base):
    """离线产物分块上传与 publication 围栏绑定，未 COMMITTED 前不作已提交证据。分块校验摘要与大小。
    分块写入时校验摘要与声明大小。OfflineImportUpload 必须坚持 Workspace

    归属与成员授权，嵌套资源引用不得跨空间隐式放行。OfflineImportUpload 处理导入或离线回传时需保持幂等键与来源标识，
    重复提交不得制造双份业务副作用。
    """

    __tablename__ = "veriq_offline_import_uploads"
    __table_args__ = (
        UniqueConstraint("workspace_id", "business_id"),
        UniqueConstraint("workspace_id", "bundle_id", "local_run_id", "local_attempt_id", "path"),
    )
    id: Mapped[str] = mapped_column("business_id", uuid_type, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_workspaces.business_id"))
    bundle_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_bundles.business_id"))
    local_run_id: Mapped[str] = mapped_column(uuid_type)
    local_attempt_id: Mapped[str] = mapped_column(uuid_type)
    actor_id: Mapped[str] = mapped_column(uuid_type, ForeignKey("veriq_users.business_id"))
    path: Mapped[str] = mapped_column(String(240, collation="ascii_bin"))
    sha256: Mapped[str] = mapped_column(hash_type)
    size_bytes: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(16))
    sensitivity: Mapped[str] = mapped_column(String(24))
    content_value: Mapped[bytes] = stored_value("content", LONGBLOB, b"")
    has_content: Mapped[bool] = presence_flag()
    content = optional_value("content", b"")
    state: Mapped[str] = mapped_column(String(16))
    storage_incarnation_value: Mapped[str] = stored_value("storage_incarnation", uuid_type, "")
    has_storage_incarnation: Mapped[bool] = presence_flag()
    storage_incarnation = optional_value("storage_incarnation", "")
    created_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    expires_at: Mapped[datetime] = mapped_column(DATETIME(fsp=6))
    expired_at_value: Mapped[datetime] = stored_value("expired_at", DATETIME(fsp=6), ABSENT_TIME)
    has_expired_at: Mapped[bool] = presence_flag()
    expired_at = optional_value("expired_at", ABSENT_TIME)


register_optional_indexes(Base.metadata)
register_relations(Base.metadata)
