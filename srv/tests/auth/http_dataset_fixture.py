"""浏览器验收服务在专用库创建示例凭证时登记固定读取目标，实际权限判断和密钥查询仍经过正式代码。"""

import httpx
from django.db import transaction
from django.db.models.signals import post_save

from srv.resources.datasets import request
from srv.resources.datasets.connection import DatasetConnection


def install(settings):
    """用浏览器夹具刚生成的标识配置部署注册表，只替换最外层传输并逐字检查客户端实际发出的参数与认证。"""
    from srv.credentials.models import CredentialVersionRow
    from srv.accounts.models import EmployeeRow
    from srv.workspaces.models import WorkspaceRow

    def provision(sender, instance, created, using, **_kwargs):
        if (
            not created
            or instance.secret_ref != "browser_catalog"
            or not WorkspaceRow.objects.using(using)
            .filter(business_id=instance.workspace_id, key="remote-form")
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
