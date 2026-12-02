"""为历史离线协议回归提供浏览器导出、清单与归档下载以及设备下载。"""

import asyncio
import json
from sqlalchemy.ext.asyncio import AsyncSession
from veriq_server.auth.authorization import Permission, WorkspaceScope
from veriq_server.db import User
from veriq_server.repositories.resource import ResourceRepository
from veriq_server.service import Problem, lock_installation
from veriq_server.services.bundle import BundleService
from veriq_server.services.runtime import RuntimeService
from veriq_server.services.workspace import WorkspaceRepository
from .base import API
from .enrollment import DeviceAPI


class BundleAPI(API):
    """浏览器态离线 Bundle 导出与下载：受导出槽位限制，清单/归档按 Workspace 授权读取；导出与下载均遵守 Workspace
    授权边界，不跨租户取归档。
    """

    async def post(self, workspace_id: str) -> None:
        """POST bundles：抢占双槽导出信号量后幂等导出；超时返回 BUNDLE_EXPORT_BUSY；导出完成后无论成败都释放
        bundle_export_slots。
        """
        req = self.body("BundleCreate")
        semaphore = self.application.settings["bundle_export_slots"]
        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=5)
        except TimeoutError:
            raise Problem(429, "BUNDLE_EXPORT_BUSY", "Bundle export capacity is busy") from None
        try:
            async with self.db.sessions() as session:
                user, _ = await self.identity(session)

                async def reauthorize(current: AsyncSession) -> User:
                    actor, _ = await self.identity(current)
                    return actor

                result = await BundleService(session, user, self.config, reauthorize).export(
                    WorkspaceScope(workspace_id),
                    req,
                    self.request.headers.get("Idempotency-Key", ""),
                )
        finally:
            semaphore.release()
        self.respond(result, 201)

    async def get(self, workspace_id: str, bundle_id: str) -> None:
        """读取授权包的清单 JSON 或按沙箱 CSP 下载归档。"""
        scope = WorkspaceScope(workspace_id)
        async with self.db.page_sessions.begin() as session:
            await lock_installation(session)
            user, _ = await self.identity(session)
            service = BundleService(session, user, self.config)
            await service.authorize(scope)
            row = await service.get(scope, bundle_id)
            repo = ResourceRepository(session, scope)
            raw = (
                await repo.artifact(
                    row.archive_hash if self.action == "bundle-download" else row.manifest_hash
                )
            ).content
        if self.action == "bundle-manifest":
            self.respond(json.loads(raw))
            return
        self.set_header("Content-Type", "application/octet-stream")
        self.set_header("Content-Disposition", f'attachment; filename="{bundle_id}.zip"')
        self.set_header("Content-Security-Policy", "sandbox")
        self.finish(raw)


class NativeBundleAPI(DeviceAPI):
    """按用户绑定设备下载已授权归档。"""

    async def get(self, workspace_id: str, bundle_id: str) -> None:
        """下载前核对设备绑定工作区、所有者和 DOWNLOAD 权限。"""
        async with self.db.sessions.begin() as session:
            await lock_installation(session)
            runtime, binding, _ = await RuntimeService(session).require_device(
                self.request.headers.get("Authorization", "")
            )
            # 下载要求 Runtime 具有明确所有者，且绑定 Workspace 与请求路径一致，避免设备绑定被用于跨空间读取离线包。
            if workspace_id != binding.workspace_id or not runtime.owner_user_id:
                raise Problem(403, "WORKSPACE_FORBIDDEN", "User-owned Workspace binding required")
            user = await session.get(User, runtime.owner_user_id)
            assert user is not None
            scope = WorkspaceScope(workspace_id)
            await WorkspaceRepository(session, scope).authorize(user, Permission.DOWNLOAD)
            row = await BundleService(session, user, self.config).get(scope, bundle_id)
            raw = (await ResourceRepository(session, scope).artifact(row.archive_hash)).content
        self.set_header("Content-Type", "application/octet-stream")
        self.set_header("Content-Disposition", f'attachment; filename="{bundle_id}.zip"')
        self.set_header("Content-Security-Policy", "sandbox")
        self.finish(raw)
