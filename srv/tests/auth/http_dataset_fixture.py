"""When the browser acceptance service creates a sample credential in the dedicated database.

Register a fixed read target; actual permission decisions and secret lookups still pass through formal code.
"""

import httpx
from django.db import transaction
from django.db.models.signals import post_save

from srv.resources.datasets import request
from srv.resources.datasets.connection import DatasetConnection


def install(settings):
    """Configure the deployment registry with identifiers the browser fixture just generated.

    Replace only the outermost transport and check the parameters and authentication the client actually sends verbatim.
    """
    from srv.credentials.models import CredentialVersionRow
    from srv.accounts.models import EmployeeRow
    from srv.workspaces.models import WorkspaceRow

    def provision(sender, instance, created, using, **_kwargs):
        if (
            not created
            or instance.secret_ref != "browser_catalog"
            or not WorkspaceRow.objects.using(using)
            .filter(business_id=instance.workspace_id, key__startswith="remote-form-")
            .exists()
        ):
            return
        actor = EmployeeRow.objects.using(using).get(email="browser-admin@example.com").business_id
        connection = DatasetConnection(
            workspace_id=instance.workspace_id,
            environment_version_id="00000000-0000-4000-8000-000000000002",
            origin="https://catalog.example",
            address="93.184.216.34",
            routes={"/items": ["GET"]},
            identity_id="dataset-reader",
            user_ids=[actor],
            credentials={
                instance.secret_ref: {"version_id": instance.business_id, "purposes": ["BEARER"]}
            },
            auth_kinds=["BEARER"],
        )

        def register_connection():
            settings.dataset_connections["00000000-0000-4000-8000-000000000001"] = connection

        transaction.on_commit(register_connection, using=using)

    post_save.connect(provision, sender=CredentialVersionRow, weak=False)

    def upstream(req):
        if (
            req.url.raw_path != b"/items?q=first&q="
            or req.headers.get("Authorization") != "Bearer browser-only-material"
        ):
            return httpx.Response(403, stream=httpx.ByteStream(b""))
        return httpx.Response(
            200, stream=httpx.ByteStream(b'{"items":[{"id":"one","name":"browser-only-material"}]}')
        )

    request.open_transport = lambda: httpx.MockTransport(upstream)
