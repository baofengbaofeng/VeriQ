"""ResourceRepository 在已授权 WorkspaceScope 内读取资源、草稿、版本、任务与内联产物，写路径必须先持有安装行锁护栏。
全部查询附加 workspace_id；产物读取校验 sha256、长度与未过期；

store 以内容寻址写入 INLINE。外部后端未过期对象在钉死内联字节前先 retire，避免双后端同时指向同一 digest。
"""

from typing import Protocol


class InlineArtifact(Protocol):
    """通过只读属性暴露内联产物内容和长度，供工作区范围内的仓储校验。"""

    @property
    def content(self) -> bytes:
        """返回已通过 sha256 校验的原始字节；不得假设可写，InlineArtifact.content 路径必须遵守 Workspace 作用域。"""
        ...

    @property
    def size_bytes(self) -> int:
        """返回与 content 长度一致的字节数，供清单交叉核对，InlineArtifact.size_bytes 路径必须遵守 Workspace 作用域。"""
        ...
