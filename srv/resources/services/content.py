"""Online Attempt evidence upload and content download.

Chunk writes are constrained by lease and fence, invisible to reports until completion, and
downloads verify the digest. This file's comments describe only the module's dedicated behavior.
create_upload establishes AttemptUpload and publication; chunk appends bytes and validates the
offset.
"""

from typing import Any
from srv.core.contracts import validate_schema
from srv.core.problem import Problem

MAX_FILE = 32 * 1024 * 1024
MAX_ATTEMPT_BYTES = 256 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024


def upload_metadata(data: dict[str, Any], *, protected: bool) -> dict[str, Any]:
    """Only protected tasks may write a bounded redacted completion manifest.

    General file limits are checked at the same time.
    """
    if protected and (
        data["kind"] != "MANIFEST"
        or data["filename"] != "completion.json"
        or data["contentType"] not in {"application/octet-stream", "application/json"}
        or data["sensitivity"] != "REDACTED"
        or data["sizeBytes"] > 65536
    ):
        raise Problem(
            409, "DATASET_EVIDENCE_FORBIDDEN", "Protected test requires structured evidence"
        )
    if data["sizeBytes"] > MAX_FILE or validate_schema("FilePath", data["filename"]):
        raise Problem(413, "UPLOAD_LIMIT", "Upload filename or size is outside limits")
    return {key: value for key, value in data.items() if key not in {"leaseToken", "fencingToken"}}
