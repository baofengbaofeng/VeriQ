import importlib
import importlib.util
from hashlib import sha256
from uuid import uuid4
import pytest
from employee_fixture import login, setup, workspace as create_workspace
from srv.core.file_volume import check_volume
from srv.core.clock import now
from srv.core.problem import Problem
from srv.persistence.django_orm import orm_alias, run_orm_transaction
from srv.reports.services.artifact import FileArtifactStore


async def test_file_cas_exact_bytes_replay_scope_integrity_and_delete(tmp_path):
    spec = importlib.util.find_spec("srv.reports.services.artifact")
    assert spec is not None, "Missing ArtifactStore implementation"
    store = importlib.import_module("srv.reports.services.artifact").FileArtifactStore(tmp_path)
    workspace = str(uuid4())
    data = b"raw\x00credential-restricted\xffevidence"
    digest = sha256(data).hexdigest()
    await store.put(workspace, digest, data)
    await store.put(workspace, digest, data)
    assert await store.read(workspace, digest, len(data)) == data
    with pytest.raises(FileNotFoundError):
        await store.read(str(uuid4()), digest, len(data))
    with pytest.raises(ValueError):
        await store.put(workspace, digest, b"changed")
    with pytest.raises(ValueError):
        await store.read("../outside", digest, len(data))
    with pytest.raises(ValueError):
        await store.read(workspace, digest, len(data) + 1)
    await store.delete(workspace, digest)
    await store.delete(workspace, digest)
    with pytest.raises(FileNotFoundError):
        await store.read(workspace, digest, len(data))


async def test_s3_real_loopback_http_exact_bytes_conditional_replay_and_delete(monkeypatch, caplog):
    from moto.server import ThreadedMotoServer
    from srv.reports.services.artifact import S3ArtifactStore
    import asyncio
    from botocore.exceptions import ClientError

    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "synthetic-test")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "synthetic-test")
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    server.start()
    host, port = server.get_host_and_port()
    try:
        store = S3ArtifactStore("veriq-test", f"http://{host}:{port}")
        await asyncio.to_thread(store.client.create_bucket, Bucket="veriq-test")
        workspace = str(uuid4())
        data = b"real-http-private-evidence"
        digest = sha256(data).hexdigest()
        await store.put(workspace, digest, data)
        await store.put(workspace, digest, data)
        assert await store.read(workspace, digest, len(data)) == data
        with pytest.raises(ValueError):
            await store.put(workspace, digest, b"changed")
        with pytest.raises(ClientError):
            await store.read(str(uuid4()), digest, len(data))
        old_incarnation, new_incarnation = str(uuid4()), str(uuid4())
        await store.put(workspace, digest, data, old_incarnation)
        await store.put(workspace, digest, data, new_incarnation)
        await store.delete(workspace, digest, old_incarnation)
        assert await store.read(workspace, digest, len(data), new_incarnation) == data
        await store.delete(workspace, digest, new_incarnation)
        await store.delete(workspace, digest)
        await store.delete(workspace, digest)
        with pytest.raises(ClientError):
            await store.read(workspace, digest, len(data))
        records = [r for r in caplog.records if getattr(r, "veriq_tag", "") == "_com_http_failure"]
        assert [record.veriq_fields["errno"] for record in records] == [412, 404, 404]
        results = [r.veriq_fields for r in caplog.records if hasattr(r, "veriq_fields")]
        assert all(digest not in repr(fields) for fields in results)
    finally:
        server.stop()


async def test_registered_volume_is_shared_and_independent_root_cannot_retire(site, tmp_path):
    """The second node sharing the database can download.

    Retire same-generation evidence only by mounting the original volume; mounting an empty volume must fail before
    physical writes.
    """
    _, db = site
    alias = orm_alias(db.settings)
    from srv.reports.artifact_orm import bind_native_volume

    shared = tmp_path / "shared"
    independent = tmp_path / "node-b"
    independent.mkdir()

    async def connect(root):
        identity = await run_orm_transaction(
            alias, lambda: bind_native_volume(alias, root, "SYSTEM:TEST"), lock_installation=True
        )
        return FileArtifactStore(root, identity)

    a = await connect(shared)
    workspace, incarnation = str(uuid4()), str(uuid4())
    content = b"cross-node evidence"
    digest = sha256(content).hexdigest()
    await a.put(workspace, digest, content, incarnation)
    b = await connect(independent)
    with pytest.raises(Problem, match="Mount the registered"):
        check_volume(independent, b.volume_id)
    with pytest.raises(Problem):
        await b.retire(workspace, digest, incarnation)
    assert not list(independent.iterdir())
    b = await connect(shared)
    assert await b.read(workspace, digest, len(content), incarnation) == content
    await b.retire(workspace, digest, incarnation)
    with pytest.raises(ValueError):
        await a.read(workspace, digest, len(content), incarnation)


async def test_adoption_verifies_existing_bytes_and_retired_generation_before_binding(
    site, tmp_path
):
    """Verify volume adoption with a live artifact under the original key and a retired storage generation.

    The binding marker may be written only after both real bytes and the empty barrier pass.
    """
    client, db = site
    alias = orm_alias(db.settings)
    from srv.reports.artifact_orm import bind_native_volume

    await setup(client)
    await login(client)
    tenant = await create_workspace(client)
    live = b"evidence predating volume registration"
    digest = sha256(live).hexdigest()
    retired_id = str(uuid4())
    store = FileArtifactStore(tmp_path)
    from srv.reports.models import ArtifactDeletionRow, ArtifactRow

    def seed_volume_inventory():
        ArtifactRow.objects.using(alias).create(
            workspace_id=tenant,
            sha256=digest,
            size_bytes=len(live),
            media_type="application/octet-stream",
            storage_backend="FILE",
            storage_incarnation="",
            content=b"",
            created_at=now(),
            created_by="SYSTEM:TEST",
            updated_by="SYSTEM:TEST",
        )
        ArtifactDeletionRow.objects.using(alias).create(
            business_id=str(uuid4()),
            workspace_id=tenant,
            sha256=digest,
            storage_backend="FILE",
            storage_incarnation=retired_id,
            has_storage_incarnation=True,
            deleted_at=now(),
            has_deleted_at=True,
            created_by="SYSTEM:TEST",
            updated_by="SYSTEM:TEST",
        )

    await run_orm_transaction(alias, seed_volume_inventory, lock_installation=True)

    async def bind(adopt=False):
        return await run_orm_transaction(
            alias,
            lambda: bind_native_volume(alias, tmp_path, "SYSTEM:TEST", adopt=adopt),
            lock_installation=True,
        )

    with pytest.raises(Problem) as blocked:
        await bind()
    assert blocked.value.code == "ARTIFACT_VOLUME_UNBOUND"
    with pytest.raises(FileNotFoundError):
        await bind(adopt=True)
    await store.put(tenant, digest, live)
    with pytest.raises(ValueError, match="retired artifact barrier"):
        await bind(adopt=True)
    assert not (tmp_path / ".veriq-volume").exists()

    await store.retire(tenant, digest, retired_id)
    bound = await bind(adopt=True)
    assert await bind() == bound
    assert (tmp_path / ".veriq-volume").read_text() == bound


@pytest.mark.parametrize("site", ["INLINE", "S3"], indirect=True)
async def test_migrate_live_file_verifies_copy_preserves_identity_and_replays(
    site, tmp_path, monkeypatch
):
    from srv.reports.artifact_migration import migrate_report_artifacts
    from srv.reports.artifact_orm import bind_native_volume, native_artifact_store
    from srv.reports.models import ArtifactRow, ArtifactDeletionRow
    from srv.reports.services.artifact import S3ArtifactStore

    client, database = site
    config = database.settings.model_copy(update={"artifact_directory": str(tmp_path)})
    alias = orm_alias(config)
    await setup(client)
    await login(client)
    workspace_id = await create_workspace(client)
    volume = await run_orm_transaction(
        alias, lambda: bind_native_volume(alias, tmp_path, "SYSTEM:TEST"), lock_installation=True
    )
    store = FileArtifactStore(tmp_path, volume)
    payload = b"\x00legacy report\xff"
    digest = sha256(payload).hexdigest()
    incarnation = str(uuid4())
    created = now()
    row = await ArtifactRow.objects.using(alias).acreate(
        workspace_id=workspace_id,
        sha256=digest,
        size_bytes=len(payload),
        media_type="application/octet-stream",
        storage_backend="FILE",
        content=b"",
        has_storage_incarnation=True,
        storage_incarnation=incarnation,
        created_at=created,
        created_by="SYSTEM:TEST",
        updated_by="SYSTEM:TEST",
    )
    await store.put(workspace_id, digest, payload, incarnation)
    path = store._path(workspace_id, digest, incarnation)
    path.write_bytes(b"x" * len(payload))
    with pytest.raises(ValueError, match="INVALID_ARTIFACT_BYTES"):
        await migrate_report_artifacts(alias, config, 1)
    await row.arefresh_from_db()
    assert row.storage_backend == "FILE"
    path.write_bytes(payload)
    if config.attachment_backend == "S3":
        original = S3ArtifactStore.put

        async def race(self, ws, sha, body, target_id):
            await original(self, ws, sha, body, target_id)
            await (
                ArtifactDeletionRow.objects.using(alias)
                .filter(business_id=target_id)
                .aupdate(updated_by="SERVICE:MAINTENANCE")
            )

        with monkeypatch.context() as patch:
            patch.setattr(S3ArtifactStore, "put", race)
            assert (await migrate_report_artifacts(alias, config, 1))["skipped"] == 1
        await row.arefresh_from_db()
        assert row.storage_backend == "FILE"

    assert (await migrate_report_artifacts(alias, config, 1))["migrated"] == 1
    assert (await migrate_report_artifacts(alias, config, 1))["migrated"] == 0
    await row.arefresh_from_db()
    assert row.created_at == created and row.storage_backend == config.attachment_backend
    assert (
        await ArtifactDeletionRow.objects.using(alias)
        .filter(storage_backend="FILE", storage_incarnation=incarnation, has_deleted_at=False)
        .acount()
        == 1
    )
    if row.storage_backend == "S3":
        destination = native_artifact_store(alias, config, "S3")
        assert (
            await destination.read(workspace_id, digest, len(payload), row.storage_incarnation)
            == payload
        )
    else:
        assert row.has_content and row.content == payload
