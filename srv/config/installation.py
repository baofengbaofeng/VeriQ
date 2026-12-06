"""Installation commands use the same database transactions and installation lock as HTTP initialization."""

from collections.abc import Callable
from typing import Any

from django.db import connections

from srv.config.settings import Settings
from srv.core.token_digest import digest
from srv.persistence.schema_integrity import installed_heads, packaged_heads
from srv.operations.audit_context import audit_actor
from srv.persistence.django_orm import lock_native_installation, orm_alias, run_orm_transaction


async def provision_setup_secret(
    settings: Settings, source: str | Callable[[], str], *, require_migrated: bool = False
) -> bool:
    """Save the setup digest, or return False when a migrated installation is already initialized."""
    alias = orm_alias(settings)
    # Load the unmanaged models after orm_alias initializes the Django registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.services.installation_orm import require_uninitialized

    def provision() -> bool:
        """Within the installation lock, hand only the digest to the database."""
        if require_migrated:
            if installed_heads(connections[alias]) != packaged_heads():
                raise ValueError("Installation requires the current migrated database")
        if lock_native_installation(alias).initialized and require_migrated:
            return False
        installation = require_uninitialized(alias)
        secret = source() if callable(source) else source
        installation.setup_secret_hash = digest(secret)
        installation.has_setup_secret_hash = True
        installation.updated_by = audit_actor()
        installation.save(
            using=alias, update_fields=["setup_secret_hash", "has_setup_secret_hash", "updated_by"]
        )

        return True

    return await run_orm_transaction(alias, provision)


async def initialize(settings: Settings, data: dict[str, Any]) -> str:
    """Consume the setup secret to create the administrator and return the employee business ID after commit."""
    alias = orm_alias(settings)
    # Load the unmanaged models after orm_alias initializes the Django registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.operations.services.installation_orm import initialize_installation

    return await run_orm_transaction(
        alias,
        lambda: initialize_installation(alias, data, audit_actor()).business_id,
        lock_installation=True,
    )
