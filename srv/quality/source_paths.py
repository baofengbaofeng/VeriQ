"""Open exact local evidence paths without resolving symbolic links."""

from collections.abc import Iterator
from contextlib import contextmanager
import os
from pathlib import Path
import re

_UNSAFE_PATH = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]")


def exact_source_path(value: str) -> Path:
    """Reject relative, normalized and control-bearing variants before accessing the path."""
    path = Path(value)
    if (
        path.anchor != "/"
        or len(path.parts) < 2
        or ".." in path.parts
        or path.as_posix() != value
        or _UNSAFE_PATH.search(value)
    ):
        raise ValueError("Evidence source requires an exact absolute path")
    return path


@contextmanager
def open_source_directory(path: Path) -> Iterator[int]:
    """Hold a directory descriptor opened component by component without following links."""
    directory = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for component in path.parts[1:]:
            child = os.open(
                component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
            )
            os.close(directory)
            directory = child
        yield directory
    finally:
        os.close(directory)
