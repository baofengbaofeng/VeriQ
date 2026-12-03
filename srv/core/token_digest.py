"""生成凭据和随机令牌的持久化摘要。"""

import hashlib


def digest(value: str) -> str:
    """对明文令牌或安装密钥做 SHA-256 十六进制摘要，数据库内只持久化摘要而从不回存明文。"""
    return hashlib.sha256(value.encode()).hexdigest()
