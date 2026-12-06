"""Production static tests generate small release inputs in a temporary installed-package directory.

Replace the resource-location boundary. They call the real Django application's file handling and authentication logic;
development tests do not need to create a release directory.

Resource resolution replaces only the srv package and does not affect other Python dependencies. This fixture does not
change make_app, handlers, or security configuration. Each test has its own tmp_path, so corrupt files do not leak into
the next scenario. The installed-package path deliberately contains the static/dist hierarchy. The fixture itself does
not start a database, Node, or a browser. Generated content is used for protocol and file-service tests and cannot serve
as a formal release artifact. The actual frontend build is read by a separate HTTPS browser test, which also generates a
test inventory only in a temporary package directory. Formal stage, wheel hook, and release-identity generation belong
to T18. The test returns the root directory so callers can precisely delete an input. All declared digests are computed
over the saved raw file bytes. UTF-8 HTML, JS, CSS, and SVG provide different kinds of real files. Internal metadata is
not copied as an additional public file.
"""

import hashlib
from contextlib import nullcontext
from importlib import resources
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

import pytest

from database_safety import assert_isolated_database

from srv import __version__
from srv.config.django_setup import setup_django

setup_django()


@pytest.fixture
def site_environment(tmp_path, monkeypatch, django_db_blocker):
    """Provide the site and independent Worker with the same test-private configuration.

    Changing the approved inventory in one test then cannot affect other tests or a shared engine release.
    """
    source = Path(os.environ.get("VERIQ_TEST_ENV_PATH", ".superpowers/sdd/veriq-1/test-env.json"))
    env = json.loads(source.read_text(encoding="utf-8"))
    dsn = env.get("mysql_dsn")
    if dsn:
        assert_isolated_database(dsn)
    with (
        TemporaryDirectory(prefix="veriq-site-", dir=tmp_path) as directory,
        monkeypatch.context() as patch,
        django_db_blocker.unblock() if dsn else nullcontext(),
    ):
        if approved := env.get("approved_engine_inventory_path"):
            private = Path(directory) / "approved-engine-inventory.json"
            try:
                raw = Path(approved).read_bytes()
            except FileNotFoundError:
                pass
            else:
                private.write_bytes(raw)
            env["approved_engine_inventory_path"] = str(private)
        with NamedTemporaryFile(
            mode="w", suffix=".json", dir=directory, encoding="utf-8", delete=False
        ) as config:
            json.dump(env, config)
        patch.setenv("VERIQ_TEST_ENV_PATH", config.name)
        yield env


@pytest.fixture
def static_package(tmp_path, monkeypatch):
    """Build in-package resources and public build metadata matching the Vite manifest format.

    Tests can independently delete or corrupt files to check production startup failures while avoiding
    writes to the source package directory that would pollute later development checks.

    The console, Trace Viewer, and browser guide documents are HTML entries. The JS and CSS fixture names match Vite's fingerprint style.
    favicon deliberately stays outside Vite's assets references; this out-of-graph file must be
    authorized by the complete inventory before it is served. .vite/manifest.json preserves the real
    entry and CSS reference structure. The isEntry flag verifies that the build truly has a loadable
    entry. The module graph is written first and then included in the complete inventory. The complete
    inventory is stably sorted by relative path for easy manual failure checking. sizeBytes comes from
    the actual length of the corresponding file. sha256 comes from the raw bytes of the corresponding
    file. The two identity metadata files have not yet been written when the inventory is generated, so
    they do not mistakenly enter their own file set and cause a hash cycle. The bytes stored in
    inventory_raw are the input to the top-level public hash. Do not reformat the inventory after
    parsing before computing the digest. version uses the current Python package version, covering
    frontend/backend version consistency. commit and buildId are explicit test identities and do not
    claim a real release source. These metadata do not carry the test database address or runtime keys.
    monkeypatch replaces only the package resources resolution boundary; non-VeriQ package requests
    still delegate to the original resource implementation. pytest automatically restores the
    replacement after the request. Temporary directories are managed by pytest and do not overwrite the
    source static directory. Tests can replace a file with a link after application startup to check
    the request-time gate.
    """
    package = tmp_path / "installed" / "srv"
    root = package / "static" / "dist"
    (root / "assets").mkdir(parents=True)
    (root / ".vite").mkdir()
    (root / "index.html").write_text('<html><div id="root">VeriQ</div></html>')
    (root / "assets" / "app-Abc123xy.js").write_text('console.log("VeriQ");')
    (root / "assets" / "app-Def456xy.css").write_text("body { color: black; }")
    (root / "favicon.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
    viewer = root / "trace-viewer"
    viewer.mkdir()
    (viewer / "index.html").write_text("<!doctype html><title>Test Trace Viewer</title>")
    (viewer / "snapshot.html").write_text("<!doctype html><title>Test Trace Snapshot</title>")
    (viewer / "sw.bundle.js").write_text('self.addEventListener("install", () => {});')
    guide = root / "guides"
    (guide / "browser").mkdir(parents=True)
    (guide / "index.html").write_text("<!doctype html><title>Test guide catalog</title>")
    (guide / "guide.css").write_text("body { color: black; }")
    (guide / "guide.js").write_text('document.documentElement.lang = "en";')
    (guide / "index.js").write_text('document.title = "Test guide catalog";')
    (guide / "browser" / "catalog.json").write_text('[{"pages":[{"id":"login"}]}]')
    (guide / "browser" / "login.html").write_text("<!doctype html><title>Test sign-in help</title>")
    manifest = {
        "index.html": {
            "file": "assets/app-Abc123xy.js",
            "isEntry": True,
            "css": ["assets/app-Def456xy.css"],
            "assets": [],
        }
    }
    raw = json.dumps(manifest).encode()
    (root / ".vite" / "manifest.json").write_bytes(raw)
    inventory = {
        "schemaVersion": "1.0",
        "files": [
            {
                "path": path.relative_to(root).as_posix(),
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "sizeBytes": path.stat().st_size,
            }
            for path in sorted(root.rglob("*"))
            if path.is_file()
        ],
    }
    inventory_raw = json.dumps(inventory).encode()
    (root / "static-manifest.json").write_bytes(inventory_raw)
    (root / "build-info.json").write_text(
        json.dumps(
            {
                "version": __version__,
                "commit": "f21e0d7648717534d77234f59808da36d5fefeae",
                "buildId": "t17-fixture",
                "staticManifestHash": hashlib.sha256(inventory_raw).hexdigest(),
            }
        )
    )
    original = resources.files
    monkeypatch.setattr(
        resources,
        "files",
        lambda anchor: package if anchor == "srv" else original(anchor),
    )
    return root
