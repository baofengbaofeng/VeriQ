"""管理工作区内的凭据版本及撤销。写入使用当前主密钥，版本投影只提供引用和状态，供管理端选择后续执行所用的版本。"""

from srv.config.settings import Settings
from srv.credentials.crypto import Keyring


def configured_keyring(settings: Settings, *, purpose: str = "veriq-credential-v1") -> Keyring:
    """从 Settings 组装含历史主密钥的 Keyring，供管理面写入与 Attempt 解析共用同一 purpose。configured_keyring
    触及凭证材料：管理面不得回传明文，日志与审计只能保留摘要或引用标识。
    """
    return Keyring(
        settings.master_key_id,
        {
            **{
                key: bytes.fromhex(value.get_secret_value())
                for key, value in settings.previous_master_keys.items()
            },
            settings.master_key_id: bytes.fromhex(settings.master_key.get_secret_value()),
        },
        purpose=purpose,
    )
