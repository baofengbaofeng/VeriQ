"""控制面分别用序列化器校验请求字段与投影已授权结果，创建、修改及其审计由各入口的当前业务事务完成。"""

from abc import ABC, abstractmethod
from typing import Any, Never, override

from rest_framework import serializers


class RequestSerializer[Instance](serializers.Serializer[Instance]):
    """依据字段定义解析并校验已登记操作的请求参数，解析结果仅交给调用方继续执行工作区权限与事务规则。"""

    @override
    def create(self, validated_data: Any) -> Never:
        """即使请求字段已经成功校验，也拒绝直接创建业务记录，保证新增动作仍通过领域入口的授权和审计事务。"""
        del validated_data
        raise TypeError("Request serializers cannot create records directly")

    @override
    def update(self, instance: Instance, validated_data: Any) -> Never:
        """拒绝针对已有对象直接应用已校验的字段，调用方需要经领域入口重新核对工作区权限、资源状态和修订。"""
        del instance, validated_data
        raise TypeError("Request serializers cannot update records directly")


class RepresentationSerializer[Instance](serializers.BaseSerializer[Instance], ABC):
    """以当前工作区已经验权的数据对象构造公开响应，保持响应字段与用于变更记录的请求文档各自独立。"""

    @override
    @abstractmethod
    def to_representation(self, instance: Instance) -> Any:
        """从已验证的业务对象提取该操作登记的响应字段，具体实现决定对外显示的信息和原有的数据精度。"""

    @override
    def to_internal_value(self, data: Any) -> Never:
        """公开响应可能含服务端计算的身份和状态字段，直接提交这类投影时拒绝解析，写入应使用登记的请求正文。"""
        del data
        raise TypeError("Representation serializers cannot validate request input")

    @override
    def create(self, validated_data: Any) -> Never:
        """响应根据已经存在的数据对象生成，调用者如果试图借此创建记录，将在触及任何持久化之前得到错误。"""
        del validated_data
        raise TypeError("Representation serializers cannot create records")

    @override
    def update(self, instance: Instance, validated_data: Any) -> Never:
        """只读投影不能更新已有业务记录，写入方需要调用持有原工作区权限和当前数据库事务的领域入口。"""
        del instance, validated_data
        raise TypeError("Representation serializers cannot update records")
