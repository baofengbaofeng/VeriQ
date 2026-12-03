"""Verify workspace isolation, optional-relation witnesses.

Parent-child write contention across independent transactions through native foreign keys.
"""

import asyncio
from threading import Event
from uuid import uuid4

from django.db import IntegrityError, connections, transaction
import pytest

from srv.persistence.django_orm import orm_alias, run_orm_connection


async def test_native_references_allow_witness_cleanup_and_reject_cross_workspace(
    migrated_settings,
):
    """Verify an optional owner automatically generates a witness, rejecting dangling, cross-scope, key-change.

    Parent-delete cases, and cleaning up the witness after the source row is deleted.
    """
    alias = orm_alias(migrated_settings)

    def operate() -> None:
        with connections[alias].cursor() as cursor:
            for workspace in ("one", "two"):
                cursor.execute(
                    "INSERT INTO veriq_workspaces(business_id,`key`) VALUES (%s,%s)",
                    (workspace, workspace),
                )
            cursor.execute(
                "INSERT INTO veriq_users(business_id,email) VALUES ('person','person@example.invalid')"
            )
            cursor.execute(
                "INSERT INTO veriq_runtimes (business_id,owner_user_id,has_owner_user_id,capabilities) "
                "VALUES ('machine','person',1,JSON_OBJECT())"
            )
            cursor.execute("SELECT owner_user_id FROM veriq_runtime_user_owners")
            assert cursor.fetchone() == ("person",)
            cursor.execute("SET @veriq_restore_references=1")
            try:
                with pytest.raises(IntegrityError, match="foreign key constraint fails"):
                    cursor.execute(
                        "INSERT INTO veriq_workspace_members(workspace_id,user_id,role,status) "
                        "VALUES ('one','absent','OWNER','ACTIVE')"
                    )
            finally:
                cursor.execute("SET @veriq_restore_references=0")
            cursor.execute(
                "INSERT INTO veriq_resources(business_id,workspace_id,kind) "
                "VALUES ('item','one','ELEMENT_CATALOG')"
            )
            with pytest.raises(IntegrityError, match="foreign key constraint fails"):
                cursor.execute(
                    "INSERT INTO veriq_resource_drafts(resource_id,workspace_id,last_editor_user_id,document_json) "
                    "VALUES ('item','two','person',JSON_OBJECT())"
                )
            with pytest.raises(IntegrityError, match="foreign key constraint fails"):
                cursor.execute(
                    "UPDATE veriq_users SET business_id='replacement' WHERE business_id='person'"
                )
            with pytest.raises(IntegrityError, match="foreign key constraint fails"):
                cursor.execute("DELETE FROM veriq_users WHERE business_id='person'")
            cursor.execute("DELETE FROM veriq_runtimes WHERE business_id='machine'")
            cursor.execute("SELECT COUNT(*) FROM veriq_runtime_user_owners")
            assert cursor.fetchone() == (0,)
            cursor.execute("DELETE FROM veriq_users WHERE business_id='person'")

    await run_orm_connection(alias, operate)


@pytest.mark.parametrize("child_first", [True, False])
async def test_concurrent_child_insert_and_parent_delete_are_serialized(
    migrated_settings, child_first
):
    """Use two real connections to delete the parent workspace or write a child member respectively.

    Proving both orders wait for the first transaction and reject the conflict.
    """
    alias = orm_alias(migrated_settings)
    workspace = str(uuid4())
    first_written = asyncio.Event()
    second_started = asyncio.Event()
    commit_first = Event()
    loop = asyncio.get_running_loop()

    def write(*, insert_child: bool, initial: bool) -> None:
        connection = connections[alias]
        with transaction.atomic(using=alias), connection.cursor() as cursor:
            if not initial:
                loop.call_soon_threadsafe(second_started.set)
            if insert_child:
                cursor.execute(
                    "INSERT INTO veriq_workspace_members (workspace_id,user_id,role,status) "
                    "VALUES (%s,'person','OWNER','ACTIVE')",
                    (workspace,),
                )
            else:
                cursor.execute("DELETE FROM veriq_workspaces WHERE business_id=%s", (workspace,))
            if initial:
                loop.call_soon_threadsafe(first_written.set)
                assert commit_first.wait(10)

    def prepare() -> None:
        with connections[alias].cursor() as cursor:
            cursor.execute(
                "INSERT INTO veriq_workspaces(business_id,`key`) VALUES (%s,'scope')", (workspace,)
            )
            cursor.execute(
                "INSERT INTO veriq_users(business_id,email) VALUES ('person','person@example.invalid')"
            )

    await run_orm_connection(alias, prepare)
    first = asyncio.create_task(
        run_orm_connection(alias, lambda: write(insert_child=child_first, initial=True))
    )
    second = None
    try:
        await asyncio.wait_for(first_written.wait(), 5)
        second = asyncio.create_task(
            run_orm_connection(alias, lambda: write(insert_child=not child_first, initial=False))
        )
        await asyncio.wait_for(second_started.wait(), 5)
        complete, _ = await asyncio.wait({second}, timeout=0.05)
        assert not complete
        commit_first.set()
        await asyncio.wait_for(first, 5)
        with pytest.raises(IntegrityError, match="foreign key constraint fails"):
            await asyncio.wait_for(second, 5)
    finally:
        commit_first.set()
        await asyncio.gather(first, *([second] if second else []), return_exceptions=True)

    def verify() -> None:
        with connections[alias].cursor() as cursor:
            for table in ("veriq_workspace_members", "veriq_workspaces"):
                cursor.execute(f"SELECT COUNT(*) FROM `{table}`")
                assert cursor.fetchone() == (int(child_first),)

    await run_orm_connection(alias, verify)
