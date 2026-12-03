"""End-to-end fixtures use Linux process descriptors to access owned subprocesses.

When a kernel call is missing, a clear error is returned so upper layers can terminate acceptance.
"""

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
    """Obtain the Linux kernel descriptor bound to the given process.

    The caller keeps rechecking creation identity, process ownership, and liveness before sending a stop signal.
    """
    return cast(int, _kernel_api(os, "pidfd_open")(pid, flags))


def send_pidfd_signal(descriptor: int, signum: int) -> None:
    """Deliver the specified signal only to a kernel descriptor the caller has verified.

    Linux lookup and permission errors are preserved; actual exit is observed separately by the caller.
    """
    _kernel_api(signal, "pidfd_send_signal")(descriptor, signum, None, 0)
