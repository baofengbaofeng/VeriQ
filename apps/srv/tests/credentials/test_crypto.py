"""用两代合成主密钥验证随机加密、工作区及版本绑定，并检查轮换后能否读取带有旧密钥标识的密文。"""

from importlib import import_module

import pytest
from cryptography.exceptions import InvalidTag


def keyring():
    """建立仅含一个活动密钥的合成密钥环，为比较同一输入的两次加密和轮换前的密文提供固定密钥材料。"""
    module = import_module("veriq_server.credentials.crypto")
    return module.Keyring("current", {"current": bytes.fromhex("ab" * 32)})


def test_encrypted_value_roundtrip_random_nonce_and_bound_identity():
    """对同一凭据加密两次核对密文差异，再逐项替换工作区、凭据引用和版本标识，要求认证标签校验失败。"""
    ring = keyring()
    value = {"password": "synthetic-protected-password", "username": "demo"}
    first = ring.encrypt("workspace-a", "business", "version-a", value)
    second = ring.encrypt("workspace-a", "business", "version-a", value)
    assert first.ciphertext != second.ciphertext
    assert b"synthetic-protected-password" not in first.ciphertext
    assert ring.decrypt("workspace-a", "business", "version-a", first) == value
    for identity in [
        ("workspace-b", "business", "version-a"),
        ("workspace-a", "fixture", "version-a"),
        ("workspace-a", "business", "version-b"),
    ]:
        with pytest.raises(InvalidTag):
            ring.decrypt(*identity, first)


def test_key_rotation_preserves_old_key_reads_and_uses_active_key():
    """轮换后用保留的旧密钥解密历史记录，再以新活动密钥封装同一明文，移除旧密钥后应拒绝读取原记录。"""
    old = keyring()
    encrypted = old.encrypt("ws", "ref", "version", {"token": "synthetic"})
    module = import_module("veriq_server.credentials.crypto")
    rotated = module.Keyring(
        "next", {"current": bytes.fromhex("ab" * 32), "next": bytes.fromhex("cd" * 32)}
    )
    assert rotated.decrypt("ws", "ref", "version", encrypted) == {"token": "synthetic"}
    replacement = rotated.encrypt(
        "ws", "ref", "version", rotated.decrypt("ws", "ref", "version", encrypted)
    )
    assert replacement.key_id == "next"
    assert rotated.decrypt("ws", "ref", "version", replacement) == {"token": "synthetic"}
    with pytest.raises(ValueError, match="KEY_UNAVAILABLE"):
        module.Keyring("next", {"next": bytes.fromhex("cd" * 32)}).decrypt(
            "ws", "ref", "version", encrypted
        )
