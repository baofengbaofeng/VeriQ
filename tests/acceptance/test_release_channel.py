"""直接验证发行目录晋升、离线安装及 CI 交付的渠道边界，确保跳过测试的产物不能进入正式发布流程。"""

from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess

import pytest
import yaml

from scripts.build_release import publish

ROOT = Path(__file__).resolve().parents[2]


def _candidate(root: Path, fields: dict[str, object]) -> Path:
    """在临时目录写入一份候选发行清单，使每个用例可以独立指定期望渠道与测试状态的字段组合。"""
    root.mkdir()
    (root / "release.json").write_text(
        json.dumps({"buildId": "candidate", **fields}), encoding="utf-8"
    )
    return root


def _checksums(root: Path) -> None:
    """按实际文件内容生成摘要清单，包含部署脚本和离线输入，模拟合法的已解压发行目录供安装入口读取。"""
    (root / "sha256sums").write_text(
        "".join(
            f"{sha256(path.read_bytes()).hexdigest()}  {path.relative_to(root).as_posix()}\n"
            for path in sorted(root.rglob("*"))
            if path.is_file() and path.name != "sha256sums"
        ),
        encoding="utf-8",
    )


@pytest.mark.parametrize(
    "fields",
    [
        {"status": "VERIFIED", "testsSkipped": True, "skipReason": "incident"},
        {"status": "VERIFIED"},
        {"status": "VERIFIED", "testsSkipped": 0},
        {"status": "VERIFIED", "testsSkipped": "false"},
        {"status": "VERIFIED", "testsSkipped": False, "skipReason": "incident"},
        {
            "status": "EMERGENCY_VERIFIED",
            "testsSkipped": True,
            "skipReason": "incident",
        },
    ],
)
def test_normal_publication_rejects_skipped_or_ambiguous_candidates(tmp_path, fields):
    """即使候选摘要和构建标识有效，只要跳测状态缺失、含糊或属于应急渠道就必须保留已有正式指针。"""
    output = tmp_path / "output"
    (output / "server-existing").mkdir(parents=True)
    (output / "server").symlink_to("server-existing")
    candidate = _candidate(tmp_path / "candidate", fields)
    _checksums(candidate)

    with pytest.raises(ValueError):
        publish(candidate, output)

    assert candidate.is_dir()
    assert (output / "server").readlink() == Path("server-existing")
    assert not (output / "server-candidate").exists()


def test_emergency_publication_uses_its_own_immutable_directory(tmp_path):
    """显式应急构建只能创建隔离的不可变版本，正式指针和旧版本字节不发生变化且不能二次覆盖。"""
    output = tmp_path / "output"
    previous = output / "server-existing"
    previous.mkdir(parents=True)
    (previous / "release.json").write_bytes(b"existing")
    (output / "server").symlink_to(previous.name)
    fields = {
        "status": "EMERGENCY_VERIFIED",
        "testsSkipped": True,
        "skipReason": "incident",
    }
    candidate = _candidate(tmp_path / "candidate", fields)
    _checksums(candidate)

    publish(candidate, output, emergency=True)

    destination = output / "emergency" / "server-candidate"
    assert json.loads((destination / "release.json").read_bytes()) == {
        "buildId": "candidate",
        **fields,
    }
    assert (output / "server").readlink() == Path("server-existing")
    assert (output / "server/release.json").read_bytes() == b"existing"
    repeated = _candidate(tmp_path / "repeat", fields)
    _checksums(repeated)
    with pytest.raises(ValueError, match="already exists"):
        publish(repeated, output, emergency=True)


def test_normal_installer_rejects_valid_emergency_checksums_before_creating_venv(
    tmp_path,
):
    """运行真实离线安装入口，带合法摘要的应急候选须在创建虚拟环境前被拒绝并保留可辨识的拒绝原因。"""
    fields = {
        "status": "EMERGENCY_VERIFIED",
        "testsSkipped": True,
        "skipReason": "incident",
    }
    candidate = _candidate(tmp_path / "candidate", fields)
    (candidate / "deploy").mkdir()
    shutil.copy2(ROOT / "deploy/install.sh", candidate / "deploy/install.sh")
    shutil.copy2(ROOT / "scripts/release_admission.py", candidate / "deploy/release_admission.py")
    _checksums(candidate)
    target = tmp_path / "env"

    result = subprocess.run(
        ["bash", str(candidate / "deploy/install.sh"), str(target)],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode != 0
    assert not target.exists()
    assert "Normal installation requires a fully tested release" in result.stderr


def test_ci_candidate_requires_regression_and_image_acceptance():
    """读取真实工作流依赖与上传规则，核对两类回归都完成才构建正式包，失败时只保留诊断证据。"""
    workflows = ROOT / ".github/workflows"
    workflow = yaml.safe_load((workflows / "server-release.yml").read_bytes())
    jobs = workflow["jobs"]
    regression = jobs["ubuntu-release"]
    assert set(regression["strategy"]["matrix"]["suite"]) == {"server", "runtime"}
    release = jobs["release-package"]
    assert set(release["needs"]) == {"admission", "ubuntu-release"}
    assert "always()" not in release["if"]
    assert release["uses"] == "./.github/workflows/server-release-suite.yml"
    reusable = yaml.safe_load((workflows / "server-release-suite.yml").read_bytes())
    assert reusable["name"] == workflow["name"]
    suite = reusable["jobs"]["ubuntu-release"]
    steps = suite["steps"]
    uploads = [
        (index, step)
        for index, step in enumerate(steps)
        if "upload-artifact@" in step.get("uses", "")
    ]
    [diagnostics, candidate] = uploads
    assert "output/server" not in diagnostics[1]["with"]["path"]
    assert "always()" in diagnostics[1]["if"]
    assert "output/server/" in candidate[1]["with"]["path"]
    assert "success()" in candidate[1]["if"] and "'release'" in candidate[1]["if"]
    [image_probe] = [
        index
        for index, step in enumerate(steps)
        if "scripts/probe_container.py" in step.get("run", "")
    ]
    assert image_probe < candidate[0]
