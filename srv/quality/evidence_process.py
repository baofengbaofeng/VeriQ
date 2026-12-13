"""Process policies shared by the evidence Git and SSH readers."""

import asyncio
from contextlib import suppress
from asyncio.subprocess import Process
import os
import signal

GIT_ENVIRONMENT = {
    "LC_ALL": "C",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_LITERAL_PATHSPECS": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ALLOW_PROTOCOL": "",
}
SSH_PUBLIC_KEY_OPTIONS = (
    "-o",
    "BatchMode=yes",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
)
SSH_FORWARDING_OPTIONS = ("-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes")


async def read_git_output(
    process: Process,
    limit: int,
    *,
    prefix: bool = False,
    process_group: bool = False,
) -> bytes | None:
    """Read bounded stdout, draining the pipe after stopping an unfinished child or group."""
    assert process.stdout is not None
    try:
        output = await process.stdout.readexactly(limit + 1)
        if prefix:
            return output[:limit]
    except asyncio.IncompleteReadError as output:
        if await process.wait() == 0:
            return output.partial
    finally:
        if process.returncode is None:
            try:
                if process_group:
                    os.killpg(process.pid, signal.SIGKILL)
                else:
                    process.kill()
            except ProcessLookupError:
                pass
            await process.communicate()
    return None


async def close_evidence_process(process: Process) -> None:
    """Drain bounded output after stopping an evidence worker, including on cancellation."""
    if process.returncode is None:
        with suppress(ProcessLookupError):
            process.kill()
    await process.communicate()
