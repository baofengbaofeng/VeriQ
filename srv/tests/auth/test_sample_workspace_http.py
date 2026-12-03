"""Verify employee identity and in-package sample reads through real Django requests."""

from importlib.util import find_spec

import test_employee_oauth_http

from srv.examples.resources import sample_package

oauth_fixture = test_employee_oauth_http.oauth_fixture


async def test_fixed_sample_requires_current_employee_and_supports_oauth(
    oauth_deployment, site, monkeypatch
):

    web, _ = site
    path = "/api/v1/examples/sample-workspace"
    denied = await web.get(path)
    assert denied.status_code == 401, denied.text
    token, _ = await test_employee_oauth_http.authorize(web, oauth_deployment)
    cookie = await web.get(path)
    assert cookie.status_code == 200, cookie.text
    assert cookie.json()["data"] == sample_package()
    oauth = await web.get(path, headers={"Authorization": "Bearer " + token})
    assert oauth.status_code == 200, oauth.text
    assert oauth.json()["data"] == cookie.json()["data"]
    bad_oauth = await web.get(path, headers={"Authorization": "Bearer wrong"})
    assert bad_oauth.status_code == 401, bad_oauth.text
    if find_spec("MySQLdb") is not None:
        from srv.examples import examples_drf

        def corrupt_package():
            raise OSError("private-installation-path")

        monkeypatch.setattr(examples_drf, "sample_package", corrupt_package)
        unavailable = await web.get(path)
        assert unavailable.status_code == 503, unavailable.text
        assert unavailable.json()["code"] == "SAMPLE_RESOURCES_UNAVAILABLE"
        assert "private-installation-path" not in unavailable.text
