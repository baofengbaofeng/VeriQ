"""Exercise the Pages staging command using a checkout with one cataloged article."""

import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
CATALOG = "guides/browser/catalog.json"
ARTICLE = "guides/browser/login.html"
PUBLIC = {
    "assets/branding/veriq-logo.svg",
    "assets/site/home.css",
    "assets/site/home.js",
    "assets/site/copy.js",
    "assets/screenshots/dashboard-en-light.svg",
    "assets/screenshots/dashboard-en-dark.svg",
    "assets/screenshots/dashboard-zh-light.svg",
    "assets/screenshots/dashboard-zh-dark.svg",
    "apps/web/src/styles/fonts/outfit-latin.woff2",
    "apps/web/src/styles/fonts/OFL.txt",
    "assets/site/theme.js",
    "index.html",
    "guides/index.html",
    "guides/index.js",
    "guides/guide.js",
    "guides/guide.css",
    CATALOG,
    ARTICLE,
}


@pytest.fixture(name="checkout")
def checkout_fixture(tmp_path):
    """Use distinct bytes for every file so swaps are observable after copying."""
    private = {"guides/browser/draft.html", "guides/desktop/index.html", "assets/screenshots/private.svg"}
    for name in PUBLIC | private:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(name.encode())
    (tmp_path / CATALOG).write_text(json.dumps([{"pages": [{"id": "login"}]}]))
    return tmp_path


def stage(checkout):
    """Run the upload preparation entry point against an isolated source checkout."""
    return subprocess.run(
        [sys.executable, "-B", str(ROOT / "scripts/stage_pages.py")],
        cwd=checkout,
        capture_output=True,
        text=True,
        check=False,
    )


def test_stage_copies_only_cataloged_public_bytes(checkout):
    """A draft beside the public article and the desktop index must stay out of the upload."""
    result = stage(checkout)
    assert result.returncode == 0, result.stderr
    site = checkout / "_site"
    assert {
        path.relative_to(site).as_posix() for path in site.rglob("*") if path.is_file()
    } == PUBLIC
    for name in PUBLIC:
        assert (site / name).read_bytes() == (checkout / name).read_bytes()


@pytest.mark.parametrize("identifiers", [["login", "login"], ["../login"], ["missing"]])
def test_rejects_invalid_or_missing_article(checkout, identifiers):
    """A malformed catalog or missing input must fail before exposing an upload directory."""
    (checkout / CATALOG).write_text(json.dumps([{"pages": [{"id": name} for name in identifiers]}]))
    assert stage(checkout).returncode != 0
    assert not (checkout / "_site").exists()


def test_requires_all_dashboard_variants(checkout):
    """Do not publish a homepage with a broken language or theme switch."""
    (checkout / "assets/screenshots/dashboard-zh-dark.svg").unlink()
    assert stage(checkout).returncode != 0
    assert not (checkout / "_site").exists()


@pytest.mark.parametrize(
    "name",
    [CATALOG, ARTICLE, "guides/browser", "assets/site/home.css", "assets/screenshots", "apps/web/src/styles/fonts"],
)
def test_rejects_linked_inputs(checkout, name):
    """Valid file content cannot make a linked source file or parent directory publishable."""
    path = checkout / name
    moved = path.rename(checkout / "original")
    path.symlink_to(moved, target_is_directory=moved.is_dir())
    assert stage(checkout).returncode != 0
    assert not (checkout / "_site").exists()


def test_preserves_preexisting_output(checkout):
    """A stale directory must be preserved for inspection and excluded from staging."""
    site = checkout / "_site"
    site.mkdir()
    stale = site / "leftover"
    stale.write_bytes(b"old site")
    assert stage(checkout).returncode != 0
    assert list(site.iterdir()) == [stale]
    assert stale.read_bytes() == b"old site"
