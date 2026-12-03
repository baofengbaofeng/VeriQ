"""
通过专用数据库验证历史主密钥重封装的批次回执与持久化结果，密钥和业务明文均使用合成输入。
"""

from collections.abc import AsyncIterator, Iterator
import contextlib
import dataclasses
import datetime
import json
import os
import pathlib
import selectors
import stat
import subprocess
import sys
import tempfile
import time
from typing import TypeAlias

from cryptography import exceptions
import httpx
import pydantic
import pytest
from django.db import connections

from srv.accounts.auth.role_policy import RolePolicy
from srv.ai.models import AiProviderRow
from srv.credentials.models import CredentialVersionRow, SecretReferenceRow
from srv.persistence.django_orm import orm_alias, run_orm_connection, run_orm_transaction
from srv.workspaces.models import WorkspaceRow

from srv.persistence import db
from srv.credentials import rekey
from srv.config import settings
from srv.credentials import crypto, service as credential_service
from srv.ai.services import ai
from srv.operations.services.audit_spool import OperationAuditSpool

_Site: TypeAlias = tuple[httpx.AsyncClient, db.Database]
_EncryptedRow: TypeAlias = CredentialVersionRow | AiProviderRow
_WORKSPACE_A = "00000000-0000-4000-8000-000000000001"
_WORKSPACE_B = "00000000-0000-4000-8000-000000000002"
_SECRET_REF = "synthetic-rekey-ref"
_IDENTITY = "00000000-0000-4000-8000-000000000003"
_SECRET_IDS = (
    "00000000-0000-4000-8000-000000000011",
    "00000000-0000-4000-8000-000000000012",
    "00000000-0000-4000-8000-000000000013",
    "00000000-0000-4000-8000-000000000014",
)
_PROVIDER_IDS = (
    "00000000-0000-4000-8000-000000000021",
    "00000000-0000-4000-8000-000000000022",
    "00000000-0000-4000-8000-000000000023",
)
_PROVIDER_VERSIONS = (
    "00000000-0000-4000-8000-000000000031",
    "00000000-0000-4000-8000-000000000032",
    "00000000-0000-4000-8000-000000000033",
)
_FIXED_TIME = datetime.datetime(2026, 1, 2, 3, 4, 5, 123456)
_CREDENTIAL_VALUE = {"username": "synthetic-rekey-user", "password": "synthetic-rekey-password"}
_PROVIDER_VALUE = "synthetic-rekey-provider-value"
_FAKE_DSN = "mysql://synthetic-rekey-user:synthetic-rekey-dsn-password@invalid.invalid/test"
_OLD_A = "A1" * 32
_OLD_B = "b2" * 32
_NEXT = "c3" * 32
_SIGNING = "d4" * 32
_HISTORY = {"old-a": _OLD_A, "old-b": _OLD_B}


def _settings(
    key_id: str, master_key: str, previous: dict[str, str] | None = None
) -> settings.Settings:
    """用指定活动主密钥和历史密钥构造配置，固定合成连接地址、签名密钥与会话时长以供轮换前后核对。"""
    return settings.Settings.model_validate(
        {
            "database_url": _FAKE_DSN,
            "public_url": "https://synthetic-veriq.invalid",
            "master_key_id": key_id,
            "master_key": master_key,
            "previous_master_keys": previous or {},
            "signing_key": _SIGNING,
            "session_hours": 19,
        }
    )


@contextlib.asynccontextmanager
async def _workspaces(database: db.Database, *workspace_ids: str) -> AsyncIterator[None]:
    """
    在专用测试库中为指定工作区建立父行与凭据引用，先提交这些行供用例写入归属明确的合成密文。

    上下文退出时只清理给定标识下的凭据版本、供应商及引用，再按外键顺序删除工作区父行。
    """
    alias = orm_alias(database.settings)

    def create_scope() -> None:
        for workspace_id in workspace_ids:
            WorkspaceRow.objects.using(alias).create(
                business_id=workspace_id,
                key=f"synthetic-rekey-{workspace_id[-1]}",
                name="Synthetic rekey workspace",
                archived=False,
                role_policy=RolePolicy.load({}).storage(),
                created_at=_FIXED_TIME,
                created_by="SYSTEM:TEST",
                updated_by="SYSTEM:TEST",
            )
            SecretReferenceRow.objects.using(alias).create(
                workspace_id=workspace_id,
                key=_SECRET_REF,
                created_at=_FIXED_TIME,
                created_by="SYSTEM:TEST",
                updated_by="SYSTEM:TEST",
            )

    def delete_scope() -> None:
        for model in (CredentialVersionRow, AiProviderRow, SecretReferenceRow):
            model.objects.using(alias).filter(workspace_id__in=workspace_ids).delete()
        WorkspaceRow.objects.using(alias).filter(business_id__in=workspace_ids).delete()

    await run_orm_transaction(alias, create_scope)
    try:
        yield
    finally:
        await run_orm_transaction(alias, delete_scope)


def _secret(
    key_settings: settings.Settings, workspace_id: str, row_id: str, *, revoked: bool = False
) -> CredentialVersionRow:
    """用指定密钥环按工作区、凭据引用和版本标识加密同一业务凭据，可标为已撤销以覆盖历史版本的重封装。"""
    ring = credential_service.configured_keyring(key_settings)
    sealed = ring.encrypt(workspace_id, _SECRET_REF, row_id, _CREDENTIAL_VALUE)
    return CredentialVersionRow(
        business_id=row_id,
        workspace_id=workspace_id,
        secret_ref=_SECRET_REF,
        key_id=sealed.key_id,
        nonce=sealed.nonce,
        ciphertext=sealed.ciphertext,
        allowed_identity_ids=[_IDENTITY],
        revoked=revoked,
        created_at=_FIXED_TIME,
        created_by="SYSTEM:TEST",
        updated_by="SYSTEM:TEST",
    )


def _provider(
    key_settings: settings.Settings, workspace_id: str, row_id: str, *, deleted: bool = False
) -> AiProviderRow:
    """按供应商用途派生密钥并绑定工作区、供应商及版本，构造可选的已删除记录以验证两类密文可分别解密。"""
    version = _PROVIDER_VERSIONS[_PROVIDER_IDS.index(row_id)]
    ring = credential_service.configured_keyring(key_settings, purpose=ai.PURPOSE)
    sealed = ring.encrypt(workspace_id, row_id, version, _PROVIDER_VALUE)
    return AiProviderRow(
        business_id=row_id,
        workspace_id=workspace_id,
        revision=7,
        config={
            "name": "Synthetic provider",
            "adapter": "OPENAI_COMPATIBLE",
            "baseURL": "https://synthetic-provider.invalid/v1",
            "model": "synthetic-rekey-model",
            "monthlyBudgetUsd": 1,
            "inputUsdPerMillion": 1,
            "outputUsdPerMillion": 2,
            "maxOutputTokens": 1024,
            "maxRequestUsd": 1,
        },
        public_base_url="https://synthetic-provider.invalid/v1",
        has_public_base_url=True,
        created_by="SYSTEM:TEST",
        updated_by="SYSTEM:TEST",
        enabled=not deleted,
        deleted=deleted,
        key_version=version,
        key_id=sealed.key_id,
        nonce=sealed.nonce,
        ciphertext=sealed.ciphertext,
    )


def _envelope(row: _EncryptedRow) -> crypto.EncryptedValue:
    """从持久记录提取密钥标识、随机数及密文字节，供测试在脱离数据库会话后复核重封装前后的信封。"""
    return crypto.EncryptedValue(row.key_id, row.nonce, row.ciphertext)


async def _provider_comparison(alias: str) -> tuple[str, bool]:
    """读取已写入密钥标识的物理列排序规则及大小写比较结果，避免因创建测试表改变生产比较语义。"""

    def compare():
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "SELECT COLLATION(key_id), key_id = %s "
                "FROM veriq_ai_providers WHERE business_id = %s",
                ("old", _PROVIDER_IDS[0]),
            )
            collation, equal = cursor.fetchone()
            return str(collation), bool(equal)

    return await run_orm_connection(alias, compare)


async def test_rekey_case_sensitive_key_ids(site: _Site) -> None:
    """
    先核对数据库对历史标识的比较结果，再用两次真实批次确认大小写不同的旧密钥不会被候选或待处理查询漏掉。
    """
    database = site[1]
    historical = _settings("Old", _OLD_A)
    rotated = _settings("old", _NEXT, {"Old": _OLD_A})
    async with _workspaces(database, _WORKSPACE_A):
        alias = orm_alias(database.settings)
        await _persist_encrypted_rows(
            database,
            [_secret(historical, _WORKSPACE_A, _SECRET_IDS[0])],
            [_provider(historical, _WORKSPACE_A, _PROVIDER_IDS[0])],
        )
        collation, equal = await _provider_comparison(alias)
        assert collation and collation.isascii()
        print(f"Provider key_id collation: {collation}; SQL Old = old: {equal}")
        first = await rekey.rekey(database, rotated, services_stopped=True, limit=1)
        second = await rekey.rekey(database, rotated, services_stopped=True, limit=1)
        assert (first, second) == (
            {"processedCount": 1, "hasMore": True, "activeKeyId": "old"},
            {"processedCount": 1, "hasMore": False, "activeKeyId": "old"},
        )
        print(
            f"Rekey Old/old receipts: {first['processedCount']} {first['hasMore']}, "
            f"{second['processedCount']} {second['hasMore']}"
        )
        provider = await AiProviderRow.objects.using(alias).aget(business_id=_PROVIDER_IDS[0])
        secret = await CredentialVersionRow.objects.using(alias).aget(business_id=_SECRET_IDS[0])
        assert (secret.key_id, provider.key_id) == ("old", "old")
        assert (secret.workspace_id, secret.secret_ref, secret.business_id) == (
            _WORKSPACE_A,
            _SECRET_REF,
            _SECRET_IDS[0],
        )
        assert (provider.workspace_id, provider.business_id, provider.key_version) == (
            _WORKSPACE_A,
            _PROVIDER_IDS[0],
            _PROVIDER_VERSIONS[0],
        )
        _assert_plaintexts((secret, provider), _settings("old", _NEXT))


@dataclasses.dataclass(frozen=True)
class _RowState:
    """同时保留业务元数据和密文信封，供分批轮换及失败回滚分别判断记录身份、随机数和密文字节的变化。"""

    metadata: tuple[object, ...]
    envelope: crypto.EncryptedValue


def _row_state(row: _EncryptedRow) -> _RowState:
    """分别提取凭据的授权及撤销信息和供应商的配置及删除状态，与密文信封一起记录供轮换前后逐项比较。"""
    metadata: tuple[object, ...]
    if isinstance(row, CredentialVersionRow):
        metadata = (
            row.workspace_id,
            row.business_id,
            row.secret_ref,
            tuple(row.allowed_identity_ids),
            row.revoked,
            row.created_at,
        )
    else:
        metadata = (
            row.workspace_id,
            row.business_id,
            row.key_version,
            row.revision,
            row.config,
            row.enabled,
            row.deleted,
        )
    return _RowState(metadata, _envelope(row))


async def _all_rows(database: db.Database) -> tuple[_EncryptedRow, ...]:
    """在新会话中按标识顺序读取全部凭据版本和供应商，先返回凭据，使分批测试可以对照每次提交的记录。"""
    alias = orm_alias(database.settings)

    def read() -> tuple[_EncryptedRow, ...]:
        return (
            *CredentialVersionRow.objects.using(alias).order_by("business_id"),
            *AiProviderRow.objects.using(alias).order_by("business_id"),
        )

    return await run_orm_transaction(alias, read)


async def _persist_encrypted_rows(
    database: db.Database,
    credentials: list[CredentialVersionRow],
    providers: list[AiProviderRow],
) -> None:
    """在同一 Django 事务保存凭据和供应商夹具，使后续轮换只会读到已提交的完整批次。"""
    alias = orm_alias(database.settings)

    def create() -> None:
        CredentialVersionRow.objects.using(alias).bulk_create(credentials)
        AiProviderRow.objects.using(alias).bulk_create(providers)

    await run_orm_transaction(alias, create)


def _snapshot(rows: tuple[_EncryptedRow, ...]) -> dict[str, _RowState]:
    """以数据库行标识为键建立轮换前后的状态索引，供回滚检查核对记录集合、业务字段和密文字节。"""
    return {row.business_id: _row_state(row) for row in rows}


def _assert_plaintexts(rows: tuple[_EncryptedRow, ...], key_settings: settings.Settings) -> None:
    """按凭据或供应商用途和各自的身份字段解密每行，逐项核对轮换后的明文仍与对应的合成输入一致。"""
    credential_ring = credential_service.configured_keyring(key_settings)
    provider_ring = credential_service.configured_keyring(key_settings, purpose=ai.PURPOSE)
    for row in rows:
        if isinstance(row, CredentialVersionRow):
            value = credential_ring.decrypt(
                row.workspace_id, row.secret_ref, row.business_id, _envelope(row)
            )
            if value != _CREDENTIAL_VALUE:
                raise AssertionError("Credential plaintext changed during rekey")
        else:
            value = provider_ring.decrypt(
                row.workspace_id, row.business_id, row.key_version, _envelope(row)
            )
            if value != _PROVIDER_VALUE:
                raise AssertionError("Provider plaintext changed during rekey")


def _assert_rewrapped(old: crypto.EncryptedValue, new: crypto.EncryptedValue) -> None:
    """核对重新封装的记录指向新的活动密钥，并分别比较新旧随机数及密文，以识别只改密钥标识的错误。"""
    assert new.key_id == "next"
    if old.nonce == new.nonce or old.ciphertext == new.ciphertext:
        raise AssertionError("Rewrapped envelope must have a fresh nonce and ciphertext")


def _assert_same_rows(actual: dict[str, _RowState], expected: dict[str, _RowState]) -> None:
    """比较整批记录快照，元数据或信封字节任一不同即以固定消息失败，使断言诊断不输出私有行内容。"""
    if actual != expected:
        raise AssertionError("Persisted row metadata or envelope bytes changed")


def _current_only(rotated: settings.Settings) -> settings.Settings:
    """从轮换后的配置提取当前主密钥并建立仅含该密钥的配置，用于验证历史密钥移除后的解密能力。"""
    return _settings(rotated.master_key_id, rotated.master_key.get_secret_value())


async def _seed_batch_matrix(database: db.Database, rotated: settings.Settings) -> None:
    """在两个工作区混合写入两代旧密钥和当前密钥加密的记录，包含已撤销凭据及已删除供应商以覆盖批次筛选。"""
    old_a = _settings("old-a", _OLD_A)
    old_b = _settings("old-b", _OLD_B)
    await _persist_encrypted_rows(
        database,
        [
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[0]),
            _secret(old_b, _WORKSPACE_B, _SECRET_IDS[1], revoked=True),
            _secret(old_a, _WORKSPACE_B, _SECRET_IDS[2]),
            _secret(rotated, _WORKSPACE_A, _SECRET_IDS[3]),
        ],
        [
            _provider(old_b, _WORKSPACE_A, _PROVIDER_IDS[0], deleted=True),
            _provider(old_a, _WORKSPACE_B, _PROVIDER_IDS[1]),
            _provider(rotated, _WORKSPACE_B, _PROVIDER_IDS[2]),
        ],
    )


async def _assert_batch(
    database: db.Database,
    rotated: settings.Settings,
    expected: tuple[int, bool],
) -> None:
    """以服务已停止和每批两条为前提调用正式重封装入口，同时核对处理条数、是否仍有后续记录和活动密钥标识。"""
    count, has_more = expected
    assert await rekey.rekey(database, rotated, services_stopped=True, limit=2) == {
        "processedCount": count,
        "hasMore": has_more,
        "activeKeyId": "next",
    }


async def _verify_batch_changes(
    database: db.Database, rotated: settings.Settings, before: dict[str, _RowState]
) -> None:
    """
    用每批提交后的数据库快照核对剩余密钥标识与信封变化，同时检查所有行的身份及策略字段是否保持一致。

    每轮把新快照作为下一批的基准，已轮换的行也因此必须保留上一批写入的信封字节。
    """
    for count, has_more, pending in (
        (2, True, (_SECRET_IDS[2], _PROVIDER_IDS[0], _PROVIDER_IDS[1])),
        (2, True, (_PROVIDER_IDS[1],)),
        (1, False, ()),
    ):
        await _assert_batch(database, rotated, (count, has_more))
        state = _snapshot(await _all_rows(database))
        assert tuple(row_id for row_id, row in state.items() if row.envelope.key_id != "next") == (
            pending
        )
        assert state.keys() == before.keys()
        for row_id, row in state.items():
            original = before[row_id]
            assert original.metadata == row.metadata
            if original.envelope.key_id == "next" or row_id in pending:
                if original.envelope != row.envelope:
                    raise AssertionError("An untouched envelope changed during rekey")
            else:
                _assert_rewrapped(original.envelope, row.envelope)
        before = state


async def test_rekey_batches_preserve_identities_and_replay(
    site: _Site, rekey_private_path: pathlib.Path
) -> None:
    """
    跨工作区与历史密钥逐批重封装，并通过重新读取的记录验证撤销状态、身份、引用与当前密钥控制行保持不变。
    """
    database = site[1]
    output = rekey_private_path / "rotated.json"
    rekey.rotate_configuration(_settings("old-a", _OLD_A, {"old-b": _OLD_B}), output, "next")
    rotated = _read_private_config(output)
    _assert_history(rotated)
    async with _workspaces(database, _WORKSPACE_A, _WORKSPACE_B):
        await _seed_batch_matrix(database, rotated)
        original = await _all_rows(database)
        assert tuple(row.key_id for row in original) == (
            "old-a",
            "old-b",
            "old-a",
            "next",
            "old-b",
            "old-a",
            "next",
        )
        _assert_plaintexts(original, rotated)
        await _verify_batch_changes(database, rotated, _snapshot(original))
        final_rows = await _all_rows(database)
        _assert_plaintexts(final_rows, _current_only(rotated))
        await _assert_batch(database, rotated, (0, False))
        _assert_same_rows(_snapshot(await _all_rows(database)), _snapshot(final_rows))


async def _seed_failure(database: db.Database, fault: str) -> crypto.EncryptedValue:
    """
    为回滚用例写入两个可解密的旧凭据版本，并按故障类型选择原样、损坏或绑定错误版本的供应商信封。

    返回供应商的完整原信封，以便重试前还原被改动的随机数和密文字节。缺密钥用例只改变重封装时的配置。
    """
    old_a = _settings("old-a", _OLD_A)
    old_b = _settings("old-b", _OLD_B)
    provider = _provider(old_b, _WORKSPACE_B, _PROVIDER_IDS[0])
    original = _envelope(provider)
    if fault == "ciphertext":
        provider.ciphertext = bytes([original.ciphertext[0] ^ 1]) + original.ciphertext[1:]
    if fault == "wrong-aad":
        ring = credential_service.configured_keyring(old_b, purpose=ai.PURPOSE)
        wrong_aad = ring.encrypt(
            _WORKSPACE_B, provider.business_id, _PROVIDER_VERSIONS[1], _PROVIDER_VALUE
        )
        provider.nonce, provider.ciphertext = wrong_aad.nonce, wrong_aad.ciphertext
    await _persist_encrypted_rows(
        database,
        [
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[0]),
            _secret(old_a, _WORKSPACE_A, _SECRET_IDS[1]),
        ],
        [provider],
    )
    return original


@contextlib.contextmanager
def _observe_secret_writes(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple[str, str]]]:
    """故障批次执行实际 Django 更新后采集业务行及密钥标识，测试再检查数据库回滚。"""
    from srv.credentials.models import CredentialVersionRow

    written: list[tuple[str, str]] = []
    save = CredentialVersionRow.save

    def observe(row, *args, **kwargs):
        """只记录已完成的数据库更新，跟踪信息不包含密文。"""
        save(row, *args, **kwargs)
        written.append((row.business_id, row.key_id))

    with monkeypatch.context() as scoped:
        scoped.setattr(CredentialVersionRow, "save", observe)
        yield written


async def _assert_failed_batch(database: db.Database, fault: str) -> None:
    """按故障种类核对整批失败的异常，缺少历史密钥应报告密钥不可用，密文或绑定版本不匹配则触发认证失败。"""
    if fault == "missing-key":
        invalid = _settings("next", _NEXT, {"old-a": _OLD_A})
        with pytest.raises(ValueError, match=r"^KEY_UNAVAILABLE$"):
            await rekey.rekey(database, invalid, services_stopped=True, limit=2)
    else:
        rotated = _settings("next", _NEXT, _HISTORY)
        with pytest.raises(exceptions.InvalidTag):
            await rekey.rekey(database, rotated, services_stopped=True, limit=2)


async def _repair_provider(database: db.Database, original: crypto.EncryptedValue) -> None:
    """在独立事务中恢复合成供应商原有随机数和密文字节，使失败批次能用原始信封再次进行完整的重封装。"""
    updated = (
        await AiProviderRow.objects.using(orm_alias(database.settings))
        .filter(business_id=_PROVIDER_IDS[0])
        .aupdate(nonce=original.nonce, ciphertext=original.ciphertext)
    )
    assert updated == 1


@pytest.mark.parametrize("fault", ("missing-key", "ciphertext", "wrong-aad"))
async def test_rekey_failed_batch_is_atomic(
    site: _Site, fault: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    让供应商解密在同批凭据实际写入后失败，验证数据库回滚当批全部变更，同时保留此前已提交的密文。
    """
    database = site[1]
    rotated = _settings("next", _NEXT, _HISTORY)
    async with _workspaces(database, _WORKSPACE_A, _WORKSPACE_B):
        original = await _seed_failure(database, fault)
        assert await rekey.rekey(database, rotated, services_stopped=True, limit=1) == {
            "processedCount": 1,
            "hasMore": True,
            "activeKeyId": "next",
        }
        before = _snapshot(await _all_rows(database))
        assert tuple(row.envelope.key_id for row in before.values()) == ("next", "old-a", "old-b")
        with _observe_secret_writes(monkeypatch) as written:
            await _assert_failed_batch(database, fault)
        assert written == [(_SECRET_IDS[1], "next")]
        _assert_same_rows(_snapshot(await _all_rows(database)), before)
        if fault != "missing-key":
            await _repair_provider(database, original)
        await _assert_batch(database, rotated, (2, False))
        rows = await _all_rows(database)
        _assert_plaintexts(rows, _current_only(rotated))
        final = _snapshot(rows)
        _assert_same_rows(
            {_SECRET_IDS[0]: final[_SECRET_IDS[0]]}, {_SECRET_IDS[0]: before[_SECRET_IDS[0]]}
        )
        _assert_rewrapped(before[_SECRET_IDS[1]].envelope, final[_SECRET_IDS[1]].envelope)
        _assert_rewrapped(original, final[_PROVIDER_IDS[0]].envelope)


@pytest.fixture(name="rekey_private_path")
def _private_path(tmp_path: pathlib.Path) -> Iterator[pathlib.Path]:
    """在用例目录内创建仅供本次命令行轮换使用的临时子目录，退出夹具时同时清理原配置及生成的密钥文件。"""
    with tempfile.TemporaryDirectory(dir=tmp_path) as directory:
        yield pathlib.Path(directory)


def _read_private_config(path: pathlib.Path) -> settings.Settings:
    """读取私有文件并经正式配置模型解析，文件读取或模型校验失败时给出固定消息，避免输出私有配置内容。"""
    try:
        return settings.Settings.model_validate_json(path.read_bytes())
    except (OSError, pydantic.ValidationError):
        raise AssertionError("Rotation did not produce valid private settings") from None


def _assert_history(rotated: settings.Settings) -> None:
    """核对活动密钥标识已切换为下一代，并逐项比较历史密钥的标识及原始内容以验证旧记录仍有解密材料。"""
    assert rotated.master_key_id == "next"
    keys = {
        key_id: value.get_secret_value() for key_id, value in rotated.previous_master_keys.items()
    }
    if keys != _HISTORY:
        raise AssertionError("Rotation did not preserve exact historical key IDs and bytes")


_CLI_SUCCESS = (
    b"VeriQ key rotation configuration created. Keep previous keys and switch configuration "
    b"before rekeying.\n"
)
_CLI_FAILURE = b"VeriQ command failed. Check configuration, file permissions and command inputs.\n"
_CLI_CAPTURE_LIMIT = 65536
_CLI_TIMEOUT = 10
_NETWORK_GUARD = """\
import os
import pathlib
import sys

def block_network(event, arguments):
    # 审计回调只根据事件名称阻止连接，忽略事件参数以免将地址或连接相关的原始数据写入尝试记录。
    del arguments
    if event in {"socket.connect", "socket.getaddrinfo", "socket.gethostbyname", "socket.sendto"}:
        try:
            pathlib.Path(__file__).with_name("network-attempted").touch()
        finally:
            os._exit(97)

sys.addaudithook(block_network)
pathlib.Path(__file__).with_name("guard-ready").touch()
"""


def _assert_no_cli_material(result: subprocess.CompletedProcess[bytes], *new_keys: str) -> None:
    """将子进程标准输出与错误输出合并检查，任一路包含连接材料、密钥、私有配置字段或堆栈都视为泄漏。"""
    combined = result.stdout + result.stderr
    markers = (
        _FAKE_DSN,
        "synthetic-rekey-user",
        "synthetic-rekey-dsn-password",
        *_HISTORY.values(),
        _SIGNING,
        *_CREDENTIAL_VALUE.values(),
        _PROVIDER_VALUE,
        *new_keys,
        '"database_url"',
        '"master_key"',
        '"previous_master_keys"',
        "Traceback (most recent call last)",
    )
    if any(marker.encode() in combined for marker in markers):
        raise AssertionError("CLI printed private configuration material or a raw traceback")


def _capture_cli(child: subprocess.Popen[bytes]) -> tuple[bytes, bytes]:
    """
    从已启动子进程的两条管道收集原始字节，读至双方关闭后按标准输出、标准错误的顺序返回两个私有字节串。

    超时或超限时抛出固定内容的断言错误。选择器在此关闭，管道和子进程由调用方负责回收。
    """
    stdout, stderr = bytearray(), bytearray()
    deadline = time.monotonic() + _CLI_TIMEOUT
    assert child.stdout is not None and child.stderr is not None
    with selectors.DefaultSelector() as selection:
        # 同时排空标准输出和标准错误，防止一条管道先写满并阻塞子进程，导致另一条管道一直等不到关闭。
        # 两路共用总字节预算和截止时间，失败诊断采用固定文本，避免将尚未检查的原始字节写入日志。
        selection.register(child.stdout, selectors.EVENT_READ, stdout)
        selection.register(child.stderr, selectors.EVENT_READ, stderr)
        while selection.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError("CLI output did not close in time")
            for ready in selection.select(remaining):
                key = ready[0]
                block = os.read(key.fd, 8192)
                if not block:
                    selection.unregister(key.fileobj)
                else:
                    key.data.extend(block)
                    if len(stdout) + len(stderr) > _CLI_CAPTURE_LIMIT:
                        raise AssertionError("CLI output exceeded the private capture limit")
    return bytes(stdout), bytes(stderr)


def _run_cli(
    config: pathlib.Path, *arguments: str, audit_status: int = 200
) -> subprocess.CompletedProcess[bytes]:
    """
    以私有配置路径和命令参数启动独立的模块入口，通过最小子进程环境和审计钩子限制本地合成验证。

    返回捕获结果前先检查已知合成私密标记、钩子启动确认和零连接尝试。捕获或守卫失败以断言结束。
    超时或捕获失败时终止仍在运行的子进程。退出前等待子进程结束、关闭管道并移除临时守卫目录。
    """
    command = [sys.executable, "-B", "-m", "veriq_server", "--config", str(config), *arguments]
    spool = OperationAuditSpool(_read_private_config(config))
    previous = {pending.request_id for pending in spool.pending()}
    with tempfile.TemporaryDirectory(dir=config.parent) as directory:
        guard_directory = pathlib.Path(directory)
        # 由新解释器在模块入口前安装审计钩子，任何联网尝试立即退出，防止通用错误掩盖提前打开数据库连接。
        (guard_directory / "sitecustomize.py").write_text(_NETWORK_GUARD, encoding="utf-8")
        environment = {
            "PYTHONPATH": directory,
            "PYTHONNOUSERSITE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        with subprocess.Popen(
            command,
            cwd=config.parent,
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            try:
                stdout, stderr = _capture_cli(child)
                status = child.wait(timeout=_CLI_TIMEOUT)
            except subprocess.TimeoutExpired:
                raise AssertionError("CLI did not exit in time") from None
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=_CLI_TIMEOUT)
        result = subprocess.CompletedProcess(command, status, stdout, stderr)
        _assert_no_cli_material(result)
        assert (guard_directory / "guard-ready").is_file()
        network_attempted = (guard_directory / "network-attempted").exists()
        assert result.returncode != 97 and not network_attempted, "CLI tried to open a connection"
        records = [
            pending.record() for pending in spool.pending() if pending.request_id not in previous
        ]
        (record,) = records
        command_name = arguments[0]
        assert record.action == f"cli.{audit_status}.run.{command_name}"
        assert record.principal == "SYSTEM:CLI_" + command_name.upper().replace("-", "_")
        assert record.actor_id is None and record.workspace_id is None
        return result


def _synthetic_cli_config(directory: pathlib.Path) -> tuple[pathlib.Path, bytes]:
    """以独占创建和仅属主可读写的权限写入合成旧密钥配置，保留精确的输入字节以供后续检查原文件。"""
    original = _settings("old-a", _OLD_A, {"old-b": _OLD_B}).model_copy(
        update={"audit_spool_directory": str(directory / "audit-spool")}
    )
    source = directory / "source.json"
    raw = json.dumps(settings.operator_config_values(original.model_dump()), indent=2).encode()
    descriptor = os.open(source, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(raw)
    return source, raw


def _assert_rotation_output(
    original: settings.Settings, output: pathlib.Path, result: subprocess.CompletedProcess[bytes]
) -> bytes:
    """检查轮换回执、文件权限和历史密钥，再确认其它配置字段未变，返回新生成的三十二字节密钥供比较。"""
    rotated = _read_private_config(output)
    key = rotated.master_key.get_secret_value()
    _assert_no_cli_material(result, key)
    if (result.returncode, result.stdout, result.stderr) != (0, _CLI_SUCCESS, b""):
        raise AssertionError("Rotation returned an unexpected CLI receipt")
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
    _assert_history(rotated)
    rotation_fields = {"master_key", "master_key_id", "previous_master_keys"}
    if rotated.model_dump(exclude=rotation_fields) != original.model_dump(exclude=rotation_fields):
        raise AssertionError("Rotation changed other effective settings or the signing key")
    decoded = bytes.fromhex(key)
    assert len(decoded) == 32
    if decoded in tuple(bytes.fromhex(value) for value in (*_HISTORY.values(), _SIGNING)):
        raise AssertionError("Rotation reused existing key material")
    return decoded


def _assert_source_unchanged(source: pathlib.Path, raw: bytes) -> None:
    """将命令执行后的私有源文件与初始字节逐一对照，出现差异时只报告文件被改写，避免展示私有配置正文。"""
    if source.read_bytes() != raw:
        raise AssertionError("CLI changed the original private configuration bytes")


def _assert_generic_failure(result: subprocess.CompletedProcess[bytes]) -> None:
    """对被拒绝的轮换命令同时核对退出码、空标准输出及固定错误消息，以便识别额外输出的敏感诊断。"""
    if (result.returncode, result.stdout, result.stderr) != (1, b"", _CLI_FAILURE):
        raise AssertionError("CLI refusal did not use its generic configuration error")


def test_rotate_master_key_writes_private_keyring(rekey_private_path: pathlib.Path) -> None:
    """
    直接运行模块入口生成独立的私有配置，检查历史密钥与其它设置的保留情况，并用两次轮换检验新密钥随机生成。
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    original = _read_private_config(source)
    keys = []
    for filename in ("next.json", "separate.json"):
        output = rekey_private_path / filename
        result = _run_cli(
            source, "rotate-master-key", "--new-key-id", "next", "--output", str(output)
        )
        keys.append(_assert_rotation_output(original, output, result))
        _assert_source_unchanged(source, raw)
    if keys[0] == keys[1]:
        raise AssertionError("Independent rotations produced the same new key")


@pytest.mark.parametrize(
    "new_id,existing",
    (
        pytest.param("old-a", False, id="current-id"),
        pytest.param("old-b", False, id="historical-id"),
        pytest.param("next", True, id="existing-output"),
    ),
)
def test_rotate_master_key_refuses_conflicts(
    rekey_private_path: pathlib.Path, new_id: str, existing: bool
) -> None:
    """
    分别拒绝当前标识、历史标识和已存在的输出目标，并逐字节检查拒绝路径没有覆盖任何操作员私有配置。
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    output = rekey_private_path / "next.json"
    existing_bytes = b"synthetic-existing-output\x00\n"
    if existing:
        output.write_bytes(existing_bytes)
    result = _run_cli(
        source,
        "rotate-master-key",
        "--new-key-id",
        new_id,
        "--output",
        str(output),
        audit_status=500 if existing else 400,
    )
    _assert_generic_failure(result)
    _assert_source_unchanged(source, raw)
    if existing:
        assert output.read_bytes() == existing_bytes
    else:
        assert not output.exists()


@pytest.mark.parametrize(
    "arguments",
    (
        pytest.param(("--limit", "1"), id="no-stop"),
        pytest.param(("--services-stopped", "--limit", "0"), id="zero-limit"),
        pytest.param(("--services-stopped", "--limit", "1001"), id="large-limit"),
    ),
)
def test_rekey_requires_quiescence_and_bounded_limit(
    rekey_private_path: pathlib.Path, arguments: tuple[str, ...]
) -> None:
    """
    在禁止外连的独立解释器中核对停机声明和批次上下限，缺少声明或超出范围均须在打开数据库连接前拒绝。
    """
    source, raw = _synthetic_cli_config(rekey_private_path)
    _assert_generic_failure(_run_cli(source, "rekey", *arguments, audit_status=400))
    _assert_source_unchanged(source, raw)
