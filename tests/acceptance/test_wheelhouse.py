"""验证离线依赖闭包仅从受锁源码构建指定驱动，并将下载、目标 ABI 和最终安装输入的摘要绑定到发行证据。"""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
from subprocess import CompletedProcess

from packaging.tags import Tag
import pytest

from scripts import wheelhouse


def _wheelhouse_inputs(tmp_path, monkeypatch, *, package_name="mysqlclient", source=b"source"):
    """在独立目录构造固定锁和下载字节，替换外部网络和宿主标签，为离线命令、闭包与失败回收提供稳定输入。"""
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
    """验证容器输入使用已核验的源码和工具，构建输出满足目标 ABI 后，离线闭包记录最终 wheel 的实际摘要。"""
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
    """锁定源码被修改或依赖没有兼容 wheel 时，验证两种情况都拒绝开始源码回退并保持安装闭包未发布。"""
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
    """即使驱动源码通过摘要检查，构建输出版本漂移、平台标签不合格或 ABI 不兼容也必须拒绝进入安装目录。"""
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
