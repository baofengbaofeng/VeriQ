"""在线 Attempt 证据上传与内容下载：分块写入受租约与围栏约束，完成前对报告不可见，下载校验 digest，
本文件注释仅描述该模块专属行为。create_upload 建立 AttemptUpload 与 publication；

chunk 追加字节并校验偏移。
"""

from typing import Any
from srv.core.contracts import validate_schema
from srv.core.problem import Problem

MAX_FILE = 32 * 1024 * 1024
MAX_ATTEMPT_BYTES = 256 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024


def upload_metadata(data: dict[str, Any], *, protected: bool) -> dict[str, Any]:
    """仅允许受保护任务写入有界脱敏完成清单，同时校验通用文件限制。"""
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
