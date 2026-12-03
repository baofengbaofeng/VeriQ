"""端到端夹具通过 Linux 的进程描述符访问自有子进程，缺失内核调用时返回明确错误以供上层终止验收。"""

from collections.abc import Callable
import errno
import os
import signal
from types import ModuleType
from typing import Any, cast


def _kernel_api(module: ModuleType, name: str) -> Callable[..., Any]:
    try:
        operation = getattr(module, name)
    except AttributeError as error:
        raise OSError(errno.ENOSYS, "Process descriptors are unavailable") from error
    return operation


def open_pidfd(pid: int, flags: int = 0) -> int:
    """取得绑定到指定进程的 Linux 内核描述符，调用方在发出停止信号之前继续复核创建身份、进程归属及活跃状态。"""
    return cast(int, _kernel_api(os, "pidfd_open")(pid, flags))


def send_pidfd_signal(descriptor: int, signum: int) -> None:
    """仅向调用方已验证的内核描述符投递指定信号，保留 Linux 的查找与权限错误，实际退出由调用方另行观察。"""
    _kernel_api(signal, "pidfd_send_signal")(descriptor, signum, None, 0)
