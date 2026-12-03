"""映射由 Django 安装迁移建立的现行物理表。"""

from __future__ import annotations

from typing import ClassVar, Self

from django.db import models


class PublishedRow(models.Model):
    """采用实际自增物理主键和显式业务标识，禁止 Django 在部署时创建或改写现有表。"""

    id: models.BigAutoField[int, int] = models.BigAutoField(primary_key=True)
    # 注解反映 Django 为具体模型自动生成的管理器，保留各模型的查询返回类型。
    objects: ClassVar[models.Manager[Self]]

    class Meta:
        """声明所有控制面映射共有的抽象基类，保留数据库生成的自增主键并把物理表结构交给发行迁移。"""

        abstract = True
        managed = False


class AttributedRow(PublishedRow):
    """为同时公开创建人与更新人的模型提供归属列，业务主体身份由具体领域核对后以普通标识写入。"""

    created_by: models.CharField[str, str] = models.CharField(max_length=64)
    updated_by: models.CharField[str, str] = models.CharField(max_length=64)

    class Meta(PublishedRow.Meta):
        """让具体业务投影继承创建人与更新人列，保留未托管基类配置，抽象映射本身不登记额外的表。"""

        abstract = True


class WorkspaceMetricRow(PublishedRow):
    """为状态计数和租约汇总等查询提供工作区列，调用方可在统计前按已授权的工作区限定查询范围。"""

    workspace_id: models.CharField[str, str] = models.CharField(max_length=36)

    class Meta(PublishedRow.Meta):
        """让具有工作区维度的现行表共享统计过滤字段，具体模型各自声明表名并继承未托管映射。"""

        abstract = True
