"""Installation commands use the same database transactions and installation lock as HTTP initialization."""

from collections.abc import Callable
from typing import Any

from srv.config.settings import Settings
from srv.core.token_digest import digest
from srv.operations.audit_context import audit_actor
from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def provision_setup_secret(settings: Settings, source: str | Callable[[], str]) -> None:
    """After confirming setup is not yet complete, obtain the secret and save its digest; when already initialized.

    Do not touch local files.
    """
    alias = orm_alias(settings)
    from srv.operations.services.installation_orm import require_uninitialized

    def provision() -> None:
        """Within the installation lock, hand only the digest to the database."""
        installation = require_uninitialized(alias)
        secret = source() if callable(source) else source
        installation.setup_secret_hash = digest(secret)
        installation.has_setup_secret_hash = True
        installation.updated_by = audit_actor()
        installation.save(
            using=alias, update_fields=["setup_secret_hash", "has_setup_secret_hash", "updated_by"]
        )

    await run_orm_transaction(alias, provision, lock_installation=True)


async def initialize(settings: Settings, data: dict[str, Any]) -> str:
    """Consume the setup secret to create the administrator and return the employee business ID after commit."""
    alias = orm_alias(settings)
    from srv.operations.services.installation_orm import initialize_installation

    return await run_orm_transaction(
        alias,
        lambda: initialize_installation(alias, data, audit_actor()).business_id,
        lock_installation=True,
    )
