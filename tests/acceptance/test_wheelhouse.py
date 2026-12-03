"""Verify the offline dependency closure builds only the specified driver from locked source.

Downloads, target ABI, and digests of final installation inputs are bound to release evidence.
"""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
from subprocess import CompletedProcess

from packaging.tags import Tag
import pytest

from scripts import wheelhouse


def _wheelhouse_inputs(tmp_path, monkeypatch, *, package_name="mysqlclient", source=b"source"):
    """Build a fixed lock and download bytes in an independent directory, replacing external network and host tags.

    This provides stable inputs for the offline command, closure, and failure recovery.
    """
    locked_source = b"source"
    tool = b"tool"
    project = tmp_path / "srv"
    project.mkdir(parents=True)
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    (scripts / "Dockerfile.mysqlclient").write_text("FROM scratch\n", encoding="utf-8")
    (project / "uv.lock").write_text(
        f'[[package]]\nname = "{package_name}"\nversion = "2.3.2"\n'
        f'sdist = {{ url = "https://locked.test/{package_name}-2.3.2.tar.gz", '
        f'hash = "sha256:{sha256(locked_source).hexdigest()}" }}\n'
        '[[package]]\nname = "tool"\nversion = "1.0.0"\n'
        'wheels = [{ url = "https://locked.test/tool-1.0.0-py3-none-any.whl", '
        f'hash = "sha256:{sha256(tool).hexdigest()}" }}]\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(
        wheelhouse,
        "sys_tags",
        lambda: [
            Tag("cp312", "cp312", "manylinux_2_36_x86_64"),
            Tag("py3", "none", "any"),
        ],
    )
    data = {
        f"https://locked.test/{package_name}-2.3.2.tar.gz": source,
        "https://locked.test/tool-1.0.0-py3-none-any.whl": tool,
        "https://locked.test/connector": b"connector",
    }
    monkeypatch.setattr(
        wheelhouse,
        "_CONNECTOR",
        {
            "url": "https://locked.test/connector",
            "hash": sha256(data["https://locked.test/connector"]).hexdigest(),
        },
    )
    monkeypatch.setattr(wheelhouse.urllib.request, "urlopen", lambda url, **_: BytesIO(data[url]))
    return locked_source


def test_only_mysqlclient_source_is_built_in_the_verified_wheelhouse(tmp_path, monkeypatch):
    """Verify the container input uses verified source and tools.

    Once the build output meets the target ABI, the offline closure records the final wheel's actual digest.
    """
    source = _wheelhouse_inputs(tmp_path, monkeypatch)
    destination = tmp_path / "release/wheelhouse"
    driver = "mysqlclient-2.3.2-cp312-cp312-manylinux_2_36_x86_64.whl"
    built = b"wheel-output"

    def run(argv, **_):
        if argv[0] == "uv":
            requirements = "tool==1.0.0\n" if "--only-group" in argv else "mysqlclient==2.3.2\n"
            return CompletedProcess(argv, 0, stdout=requirements)
        assert argv[:3] == ["docker", "buildx", "build"]
        assert argv[argv.index("--platform") + 1] == "linux/amd64"
        context = Path(argv[-1])
        assert (context / "mysqlclient-2.3.2.tar.gz").read_bytes() == source
        assert (context / "mariadb-connector-c-3.4.8.tar.gz").read_bytes() == b"connector"
        tools = context / "tools"
        assert (tools / "tool-1.0.0-py3-none-any.whl").read_bytes() == b"tool"
        assert "--hash=sha256:" + sha256(b"tool").hexdigest() in (
            tools / "requirements.txt"
        ).read_text(encoding="utf-8")
        export = Path(argv[argv.index("--output") + 1].removeprefix("type=local,dest="))
        export.mkdir(parents=True, exist_ok=True)
        (export / driver).write_bytes(built)
        return CompletedProcess(argv, 0)

    entries = wheelhouse.wheelhouse(tmp_path, destination, run)
    assert entries == [
        {
            "name": "mysqlclient",
            "version": "2.3.2",
            "filename": driver,
            "sha256": sha256(built).hexdigest(),
            "sourceFilename": "mysqlclient-2.3.2.tar.gz",
            "sourceSha256": sha256(source).hexdigest(),
            "connectorSha256": sha256(b"connector").hexdigest(),
        }
    ]
    assert {path.name for path in destination.iterdir()} == {driver, "requirements.txt"}
    assert (destination / "requirements.txt").read_text(encoding="utf-8") == (
        f"mysqlclient==2.3.2 --hash=sha256:{sha256(built).hexdigest()}\n"
    )


@pytest.mark.parametrize(
    ("package", "source", "error"),
    [
        ("mysqlclient", b"tampered", "Locked package hash mismatch"),
        ("other", b"source", "No compatible locked wheel: other"),
    ],
)
def test_unknown_or_unverified_sources_cannot_be_built(
    tmp_path, monkeypatch, package, source, error
):
    """When locked source is modified or a dependency has no compatible wheel, both cases refuse a source fallback.

    The installation closure stays unpublished.
    """
    _wheelhouse_inputs(tmp_path, monkeypatch, package_name=package, source=source)
    destination = tmp_path / "release" / "wheelhouse"

    def run(argv, **_):
        assert argv[0] == "uv"
        requirements = "tool==1.0.0\n" if "--only-group" in argv else f"{package}==2.3.2\n"
        return CompletedProcess(argv, 0, stdout=requirements)

    with pytest.raises(ValueError, match=error):
        wheelhouse.wheelhouse(tmp_path, destination, run)
    assert not (destination / "requirements.txt").exists()
    assert not list(destination.glob("*.whl"))


@pytest.mark.parametrize(
    "filename",
    [
        "mysqlclient-2.3.2-cp312-cp312-linux_x86_64.whl",
        "mysqlclient-2.3.2-cp312-cp312-manylinux_2_37_x86_64.whl",
        "mysqlclient-2.3.3-cp312-cp312-manylinux_2_36_x86_64.whl",
    ],
)
def test_nonportable_or_wrong_version_driver_is_rejected(tmp_path, monkeypatch, filename):
    """Even when driver source passes the digest check, a build output must be rejected.

    Version drift, an unqualified platform tag, or an incompatible ABI must not enter the installation directory.
    """
    _wheelhouse_inputs(tmp_path, monkeypatch)
    destination = tmp_path / "release/wheelhouse"

    def run(argv, **_):
        if argv[0] == "uv":
            requirements = "tool==1.0.0\n" if "--only-group" in argv else "mysqlclient==2.3.2\n"
            return CompletedProcess(argv, 0, stdout=requirements)
        export = Path(argv[argv.index("--output") + 1].removeprefix("type=local,dest="))
        export.mkdir(parents=True)
        (export / filename).write_bytes(b"bad output")
        return CompletedProcess(argv, 0)

    with pytest.raises(ValueError, match="Unexpected mysqlclient wheel identity or ABI"):
        wheelhouse.wheelhouse(tmp_path, destination, run)
    assert sorted(path.name for path in destination.parent.iterdir()) == ["wheelhouse"]
    assert not list(destination.iterdir())
