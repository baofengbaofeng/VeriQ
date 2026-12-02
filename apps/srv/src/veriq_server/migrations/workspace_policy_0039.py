"""0039 的冻结工作区结构和初始角色授权。"""

import json

from sqlalchemy.engine import Connection

from .schema_0038_checks import read_shapes, shape_digest

WORKSPACE_ROLE_POLICY_SHAPE = "b1eb722616cb8785e460db2c162ce83fad827719a64737d66dd828be72ff08d1"
_PREVIOUS_SHAPE = "6a37e454d1c3568832124707075a992752a40f8bfdb54357b242c52cdebd0748"
_DEFAULT = {
    "version": 1,
    "roles": {
        "OWNER": [
            "download",
            "edit",
            "execute",
            "manage_environment",
            "manage_members",
            "manage_role_policy",
            "manage_workspace",
            "ownership",
            "publish",
            "read_audit",
            "read_security_audit",
            "view",
        ],
        "ADMIN": [
            "download",
            "edit",
            "execute",
            "manage_environment",
            "manage_members",
            "manage_workspace",
            "publish",
            "read_audit",
            "view",
        ],
        "EDITOR": ["download", "edit", "execute", "read_audit", "view"],
        "EXECUTOR": ["download", "execute", "read_audit", "view"],
        "VIEWER": ["read_audit", "view"],
    },
}


def _workspace_shape(connection: Connection) -> str:
    shape = read_shapes(connection).get("veriq_workspaces")
    return shape_digest(shape, retain_table_collation=False) if shape is not None else "missing"


def upgrade_workspace_role_policy(connection: Connection) -> None:
    """恢复中断留下的结构，初始化现有工作区的权限策略。"""
    actual = _workspace_shape(connection)
    if actual == _PREVIOUS_SHAPE:
        connection.exec_driver_sql(
            "ALTER TABLE veriq_workspaces "
            "ADD COLUMN role_policy JSON NOT NULL DEFAULT (JSON_OBJECT())"
        )
        actual = _workspace_shape(connection)
    if actual != WORKSPACE_ROLE_POLICY_SHAPE:
        raise RuntimeError("0039 unexpected physical schema for veriq_workspaces")
    # ALTER 会隐式提交，重跑时只填充仍为空对象的旧记录，保留已有配置和原更新时间。
    connection.exec_driver_sql(
        "UPDATE veriq_workspaces SET role_policy=CAST(%s AS JSON), updated_at=updated_at "
        "WHERE JSON_TYPE(role_policy)='OBJECT' AND JSON_LENGTH(role_policy)=0",
        (json.dumps(_DEFAULT, separators=(",", ":")),),
    )
