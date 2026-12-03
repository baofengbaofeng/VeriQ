"""Directly verify the channel boundaries of release promotion, offline installation, and CI delivery.

Artifacts that skipped tests must not enter the official release flow.
"""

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
    """Write a candidate release manifest into a temporary directory.

    Each case can independently specify the desired field combination of channel and test status.
    """
    root.mkdir()
    (root / "release.json").write_text(
        json.dumps({"buildId": "candidate", **fields}), encoding="utf-8"
    )
    return root


def _checksums(root: Path) -> None:
    """Generate a digest list from actual file contents, including deployment scripts and offline inputs.

    This simulates a legal extracted release directory for the installation entry point to read.
    """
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
    """Even when candidate digests and the build ID are valid, an existing official pointer must be kept.

    This applies when the skip-test status is missing, ambiguous, or belongs to the emergency channel.
    """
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
    """An explicit emergency build may create only an isolated immutable version.

    The official pointer and old version bytes stay unchanged and cannot be overwritten twice.
    """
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
    """Run the real offline installation entry.

    An emergency candidate with valid digests must be rejected before a virtual environment is created, with a
    recognizable reason.
    """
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
    """Read real workflow dependencies and upload rules.

    Verify the official package is built only after both regression suites complete, and only diagnostic evidence
    is kept on failure.
    """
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
