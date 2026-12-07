"""Verify the rolling dashboard windows on the authorized production HTTP route."""

from datetime import date, datetime, timedelta
from uuid import uuid4

from employee_fixture import login, setup, workspace


async def test_dashboard_rolling_period_and_legacy_daily_window(site):
    """Check real window bounds, hourly zero filling, isolation and invalid selectors."""
    web, _ = site
    assert (await setup(web)).is_success
    assert (await login(web)).is_success
    scope = await workspace(web)
    other = await workspace(web, "other")
    root = f"/api/v1/workspaces/{scope}"
    dashboard = root + "/quality/dashboard"

    assignment = await web.post(
        root + "/manual-tests",
        json={
            "requestId": str(uuid4()),
            "title": "Within the reporting window",
            "steps": [{"instruction": "Run the scenario", "expected": "Pass"}],
        },
    )
    assert assignment.is_success, assignment.text

    async def read(path=dashboard, **params):
        response = await web.get(path, params=params)
        assert response.is_success, response.text
        return response.json()["data"]

    hourly = await read(period="24H")
    assert hourly["period"] == "24H"
    assert datetime.fromisoformat(hourly["asOf"]) - datetime.fromisoformat(
        hourly["startAt"]
    ) == timedelta(days=1)
    assert len(hourly["trend"]) == 30
    points = hourly["periodTrend"]
    assert len(points) == 25 and all(point["runs"] == 0 for point in points)
    hours = [datetime.fromisoformat(point["at"]) for point in points]
    assert set(end - start for start, end in zip(hours, hours[1:])) == {timedelta(hours=1)}
    assert hourly["manual"]["total"] == 1
    assert (await read(dashboard.replace(scope, other), period="ALL"))["manual"]["total"] == 0

    legacy = await read(days=7)
    assert legacy["days"] == 7 and len(legacy["trend"]) == 7
    assert "period" not in legacy and "at" not in legacy["trend"][0]
    assert date.fromisoformat(legacy["startDay"]) == datetime.fromisoformat(
        legacy["asOf"]
    ).date() - timedelta(days=6)
    for query in ("period=14D", "period=7D&period=24H", "period=ALL&days=30"):
        assert (await web.get(dashboard + "?" + query)).status_code == 400
