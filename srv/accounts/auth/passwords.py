"""为员工登录与改密提供 Argon2 口令散列和校验，将昂贵计算交给调用方可等待的后台线程。"""

import asyncio
import secrets

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError

from srv.core.problem import Problem

password_hasher = PasswordHasher()
# 空账户的占位摘要由随机输入预先生成，只用于承担与真实账户相同的 Argon2 校验工作。
# 本进程只有在平台默认参数发生变化时才重新派生摘要；启动其他 CLI 命令也不必重复支付这次密码计算的成本。
dummy_hash = (
    "$argon2id$v=19$m=65536,t=3,p=4$fA6lnXiGCBmC4d4l5ASLmQ$"
    "hXCGKuhCOqhBjyGFmYVY1FmImDMy6+FkP65Lonp6wV8"
)
if password_hasher.check_needs_rehash(dummy_hash):
    dummy_hash = password_hasher.hash(secrets.token_urlsafe(32))


async def hash_password(password: str) -> str:
    """校验长度后用 Argon2 在线程池中异步哈希口令；过短或过长一律以 WEAK_PASSWORD 拒绝。"""
    if len(password) < 12 or len(password) > 1024:
        raise Problem(400, "WEAK_PASSWORD", "Password must contain 12 to 1024 characters")
    return await asyncio.to_thread(password_hasher.hash, password)


async def verify(password_hash: str, password: str) -> bool:
    """在线程池中校验 Argon2 摘要，VerificationError 统一归一为 False 而不泄露哈希细节。"""
    try:
        return await asyncio.to_thread(password_hasher.verify, password_hash, password)
    except VerificationError:
        return False
