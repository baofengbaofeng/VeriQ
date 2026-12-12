"""Exercise preferences and paged sorting across independent real ASGI sessions."""

from employee_fixture import client, login, setup
from srv.accounts.models import UserPreferencesRow
from srv.operations.models import AuditRow
from srv.persistence.django_orm import orm_alias


async def test_preferences_and_ordering(site):
    """Only the verified employee can read or change preferences. Rejections do not commit."""
    browser, db = site
    alias = orm_alias(db.settings)
    path = "/api/v1/account/preferences"
    users = "/api/v1/admin/users"
    await setup(browser)
    assert (await browser.get(path)).status_code == 401
    await login(browser)
    saved = {"language": "zh", "theme": "dark", "timeZone": "Asia/Shanghai"}
    assert (await browser.patch(path, json=saved)).status_code == 200
    order = "systemAdmin:asc,createdAt:desc"
    selection = {"tableSort": {"table": "users", "sort": order}}
    expected = {**saved, "sorts": {"users": order}}
    assert (await browser.patch(path, json=selection)).json()["data"] == expected
    for name in ("first", "second"):
        response = await browser.post(
            users,
            json={
                "email": name + "@example.com",
                "displayName": name,
                "password": "Long password 123!",
                "systemAdmin": False,
            },
        )
        assert response.status_code == 201
    async with client(browser, "admin@example.com") as second:
        assert (await second.get(path)).json()["data"] == expected
        assert (
            await second.patch(path, json={"theme": "light"}, headers={"X-CSRF-Token": "wrong"})
        ).status_code == 403
    async with client(browser, "first@example.com") as other:
        assert (await other.get(path)).json()["data"] == {"sorts": {}}
        assert (await other.patch(path, json={"language": "en"})).status_code == 200
    for number, name in enumerate(("second", "first", "admin"), 1):
        response = await browser.get(users, params={"page": number, "size": 1, "sort": order})
        data = response.json()["data"]
        assert data["total"] == 3 and data["items"][0]["email"] == name + "@example.com"
    audits = AuditRow.objects.using(alias).filter(action="account.preferences.update")
    assert await audits.acount() == 3
    for raw in (
        "",
        "email:asc",
        "createdAt:ASC",
        "createdAt:asc,createdAt:desc",
        "createdAt:desc --",
        "status:asc",
        "membership:asc",
        "createdAt:desc, ",
        "id__name:asc",
        "x" * 257,
    ):
        assert (await browser.get(users, params={"sort": raw})).status_code == 400
    assert (await browser.get(users + "?sort=disabled:asc&sort=createdAt:desc")).status_code == 400
    for invalid in (
        {},
        {"userId": "other", "theme": "dark"},
        {"theme": "black"},
        {"language": 1},
        {"timeZone": "Europe/Invalid"},
        {"timeZone": " UTC"},
        {"tableSort": {}},
        {"tableSort": {"table": "bad", "sort": ""}},
        {"tableSort": {"table": "httpHeaders", "sort": "value.price:asc"}},
        {"tableSort": {"table": "datasetRows", "sort": "type:asc"}},
        {"tableSort": {"table": "users", "sort": "email:asc"}},
    ):
        result = await browser.patch(path, json=invalid)
        assert result.status_code == 400, (invalid, result.text)
    assert await audits.acount() == 3
    assert await UserPreferencesRow.objects.using(alias).acount() == 2
    assert (await browser.get(path)).json()["data"] == expected
    assert (await browser.patch(path, json={"tableSort": {"table": "users", "sort": ""}})).json()[
        "data"
    ] == {**saved, "sorts": {}}
