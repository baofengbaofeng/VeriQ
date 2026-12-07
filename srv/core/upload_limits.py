"""Byte and file-count limits for employee attachment uploads."""

ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024
ATTACHMENT_BATCH_COUNT = 10


def attachment_body_bytes(count: int) -> int:
    """Allow standard Base64 expansion plus space for the ordinary JSON request fields."""
    return count * (4 * ((ATTACHMENT_FILE_BYTES + 2) // 3)) + 256 * 1024
