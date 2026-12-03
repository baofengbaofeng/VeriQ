"""使用真实员工 HTTP 会话创建安装、工作区和成员，供跨领域测试共享相同的授权与防伪流程。"""

from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlsplit

import httpx


async def setup(c):
    """使用测试环境预置的安装密钥创建首位管理员，返回完整响应以供并发安装用例检查冲突状态。"""
    return await c.post(
        "/api/v1/setup",
        json={
            "installationSecret": "operator-secret",
            "email": "admin@example.com",
            "displayName": "Administrator",
            "password": "Long password 123!",
        },
    )


async def login(c, email="admin@example.com", password="Long password 123!"):
    """通过登录接口建立指定用户的会话，成功后同步新令牌使后续修改请求携带当前会话的防伪凭证。"""
    r = await c.post("/api/v1/auth/login", json={"email": email, "password": password})
    if r.status_code == 200:
        c.headers["X-CSRF-Token"] = r.json()["data"]["csrfToken"]
    return r


@asynccontextmanager
async def client(c, email, password="Long password 123!"):
    """为指定成员打开独立的浏览器会话，从安装接口取得防伪令牌后再登录，供跨角色的权限检查使用。"""
    async with httpx.AsyncClient(
        base_url=str(c.base_url),
        headers={"Origin": str(c.base_url).rstrip("/")},
        trust_env=False,
        timeout=c.timeout,
    ) as other:
        other.headers["X-CSRF-Token"] = (await other.get("/api/v1/setup")).json()["data"][
            "csrfToken"
        ]
        assert (await login(other, email, password)).status_code == 200
        yield other


async def workspace(c, key="alpha"):
    """通过工作区接口创建具有指定业务键的测试空间，成功后返回服务分配的标识以构造成员和资源请求。"""
    r = await c.post("/api/v1/workspaces", json={"key": key, "name": key.title()})
    assert r.status_code == 201, r.text
    return r.json()["data"]["id"]


async def invite(c, ws, email="member@example.com", role="VIEWER"):
    """经工作区接口按指定角色发出邀请，从返回链接的片段里提取接受邀请所需的一次性凭据。"""
    r = await c.post(f"/api/v1/workspaces/{ws}/invitations", json={"email": email, "role": role})
    assert r.status_code == 201, r.text
    return parse_qs(urlsplit(r.json()["data"]["invitationUrl"]).fragment)["token"][0]


async def accept(c, token, **data):
    """将邀请令牌与可选的新用户资料提交到公开接受接口，保留完整响应供重放、过期及身份校验使用。"""
    return await c.post("/api/v1/auth/invitations/accept", json={"token": token, **data})


async def new_member(c, ws, email="member@example.com", role="VIEWER"):
    """通过发出和接受邀请建立可登录的工作区成员，返回成员账号标识以便后续变更角色或停用账号。"""
    token = await invite(c, ws, email, role)
    r = await accept(c, token, password="Long password 123!", displayName=email)
    assert r.status_code == 200, r.text
    return r.json()["data"]["id"]
