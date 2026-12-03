"""Verify that successes and failures at the mail and database transport boundaries each log exactly one result.

Expose no message or statement body, and that logging faults do not affect call results.
"""

import smtplib

import pytest
from django.db import DatabaseError, connections

from srv.persistence.django_orm import orm_alias, run_orm_connection
from srv.core import outbound
from srv.accounts.delivery import SMTPDelivery
from srv.config.settings import Settings


@pytest.mark.parametrize("rejected", [False, True])
async def test_smtp_emits_one_result_without_message_content(monkeypatch, caplog, rejected):
    class SMTPConnection:
        def __init__(self, host, port, *, timeout):
            if rejected:
                raise smtplib.SMTPConnectError(421, b"private SMTP reply")

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def send_message(self, message):
            return {}

    monkeypatch.setattr(smtplib, "SMTP", SMTPConnection)
    smtp = SMTPDelivery(
        Settings.model_construct(
            smtp_host="localhost", smtp_from="sender@example.com", smtp_security="none"
        )
    )
    caplog.set_level(20)
    if rejected:
        with pytest.raises(smtplib.SMTPConnectError):
            await smtp.send("recipient@example.com", "private subject", "private body")
    else:
        await smtp.send("recipient@example.com", "private subject", "private body")
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "").startswith("_com_smtp")]
    assert [record.veriq_tag for record in records] == [
        "_com_smtp_failure" if rejected else "_com_smtp_success"
    ]
    for marker in (
        "recipient@example.com",
        "private subject",
        "private body",
        "private SMTP reply",
    ):
        assert marker not in caplog.text


@pytest.fixture
def database_alias(site_environment):
    """Use the protected test connection to verify actual MySQL transport logs.

    Tests execute only read-only probes.
    """
    return orm_alias(
        Settings(
            database_url=site_environment["mysql_dsn"],
            public_url="http://127.0.0.1:18889",
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )


async def test_database_emits_one_result_per_cursor_operation_without_sql(database_alias, caplog):
    """The actual database logs only fixed verbs and results.

    Query parameters, column names, and return values do not enter diagnostics.
    """
    caplog.set_level(20)

    def read():
        with connections[database_alias].cursor() as cursor:
            caplog.clear()
            cursor.execute("SELECT %s", ("private-result-marker",))
            assert cursor.fetchone() == ("private-result-marker",)
            with pytest.raises(DatabaseError):
                cursor.execute("SELECT private_missing_column")

    await run_orm_connection(database_alias, read)
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "").startswith("_com_mysql")]
    assert [(r.veriq_tag, r.veriq_fields["method_name"]) for r in records] == [
        ("_com_mysql_success", "SELECT"),
        ("_com_mysql_failure", "SELECT"),
    ]
    fields = repr([record.veriq_fields for record in records])
    assert "private-result-marker" not in fields
    assert "private_missing_column" not in fields


async def test_database_operation_is_independent_of_log_sink_failure(database_alias, monkeypatch):
    """When log output fails, both real SQL results and exceptions raised by the database are returned to the caller."""

    def broken_sink(*args, **kwargs):
        raise OSError("log sink unavailable")

    monkeypatch.setattr(outbound, "log", broken_sink)

    def read():
        with connections[database_alias].cursor() as cursor:
            cursor.execute("SELECT 42")
            assert cursor.fetchone() == (42,)
            with pytest.raises(DatabaseError):
                cursor.execute("SELECT missing_column")

    await run_orm_connection(database_alias, read)


async def test_database_connect_failure_is_recorded_before_cursor_execution(
    caplog, django_db_blocker
):
    """A connection failure registers only the connection action and error type or number.

    Diagnostics need no access to the database or raw password.
    """
    alias = orm_alias(
        Settings(
            database_url="mysql://hidden-user:sensitive-password@127.0.0.1:1/veriq_test",
            public_url="http://127.0.0.1:18889",
            master_key="a" * 64,
            signing_key="b" * 64,
            environment="development",
        )
    )
    with django_db_blocker.unblock(), pytest.raises(DatabaseError):
        await run_orm_connection(alias, lambda: connections[alias].ensure_connection())
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "") == "_com_mysql_failure"]
    assert len(records) == 1
    fields = records[0].veriq_fields
    assert fields["method_name"] == "CONNECT"
    assert fields["errno"] == 2002 or fields["errno"] == 2003
    assert "sensitive-password" not in repr(fields)
