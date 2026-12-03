"""对模型输入和输出应用一致的敏感数据投影。"""

from typing import Any

from srv.reports.services.report import redact


def sanitize(value: Any, protected: set[str] | None = None) -> Any:
    """递归清理提示与上下文中的受保护密钥字段，防止回显泄露，sanitize 遵守本文件边界，失败返回稳定 Problem，
    并在事务提交前完成全部不变量检查。
    """
    value = redact(value, protected or set())
    if isinstance(value, str):
        return "[WITHHELD_REFERENCE]" if "secretRef" in value or "{{secret" in value else value
    if isinstance(value, list):
        return [sanitize(v, protected) for v in value]
    if isinstance(value, dict):
        return {
            k: (
                "[WITHHELD]"
                if k.lower()
                in {
                    "secretref",
                    "secretrefs",
                    "secretversions",
                    "credentialreferences",
                    "apikey",
                    "api_key",
                    "headers",
                    "cookies",
                    "securityschemes",
                    "authorization",
                    "x-api-key",
                }
                else sanitize(v, protected)
            )
            for k, v in value.items()
        }
    return value
