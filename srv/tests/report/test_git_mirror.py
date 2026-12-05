"""Verify immutable, bounded source reads from an operator-approved bare Git mirror."""

from hashlib import sha256
from pathlib import Path
import subprocess

from pydantic import ValidationError
import pytest

from srv.config.settings import Settings
from srv.quality.git_mirror import GitMirrorError, GitMirrorFile, fetch_git_mirror_file


URL = "https://git.example/project.git"


def settings(mirrors):
    return Settings(
        database_url="mysql://synthetic:synthetic@127.0.0.1:1/veriq_test",
        public_url="https://veriq.example",
        master_key="1" * 64,
        signing_key="2" * 64,
        quality_git_mirrors=mirrors,
    )


def git(path, *command):
    return (
        subprocess.check_output(
            ["git", "-C", str(path), *command], stderr=subprocess.DEVNULL, timeout=10
        )
        .decode()
        .strip()
    )


@pytest.fixture
def mirror(tmp_path):
    work = tmp_path.resolve() / "work"
    work.mkdir()
    git(work, "init", "--quiet")
    git(work, "config", "user.name", "VeriQ Test")
    git(work, "config", "user.email", "veriq@example.test")
    git(work, "config", "commit.gpgsign", "false")
    (work / "README.md").write_text("Pinned source evidence\n")
    (work / "raw.bin").write_bytes(b"binary\x00")
    (work / "large.md").write_bytes(b"n" * (256 * 1024 + 1))
    (work / "link.md").symlink_to("README.md")
    git(work, "add", ".")
    git(work, "commit", "--quiet", "-m", "Initial evidence")
    original = git(work, "rev-parse", "HEAD")
    (work / "README.md").write_text("Later source evidence\n")
    git(work, "commit", "--quiet", "-am", "Advance the branch")
    target = tmp_path.resolve() / "mirror.git"
    git(work, "clone", "--quiet", "--bare", "--no-hardlinks", str(work), str(target))
    git(target, "gc", "--quiet")
    return target, original


async def test_mirror_reads_exact_commit_across_branch_changes(mirror):
    directory, original = mirror
    cfg = settings({URL: str(directory)})
    result = await fetch_git_mirror_file(cfg, URL, original, "README.md")
    content = "Pinned source evidence\n"
    assert result == GitMirrorFile(
        original, "README.md", sha256(content.encode()).hexdigest(), content
    )


@pytest.mark.parametrize("path", ["link.md", "raw.bin", "large.md", "missing.md", "../README.md"])
async def test_mirror_rejects_unavailable_or_unsafe_objects(mirror, path):
    directory, original = mirror
    with pytest.raises(GitMirrorError, match=r"GIT_MIRROR_(?:INVALID_SELECTION|FILE_UNAVAILABLE)"):
        await fetch_git_mirror_file(settings({URL: str(directory)}), URL, original, path)


async def test_mirror_rejects_unapproved_url_moving_ref_and_aliased_directory(mirror, tmp_path):
    directory, original = mirror
    alias = tmp_path.resolve() / "alias.git"
    alias.symlink_to(directory, target_is_directory=True)
    with pytest.raises(GitMirrorError, match="GIT_MIRROR_SOURCE_UNAVAILABLE"):
        await fetch_git_mirror_file(settings({URL: str(alias)}), URL, original, "README.md")
    cfg = settings({URL: str(directory)})
    with pytest.raises(GitMirrorError, match="GIT_MIRROR_SOURCE_UNKNOWN"):
        await fetch_git_mirror_file(cfg, URL + "/", original, "README.md")
    with pytest.raises(GitMirrorError, match="GIT_MIRROR_INVALID_SELECTION"):
        await fetch_git_mirror_file(cfg, URL, "HEAD", "README.md")


async def test_mirror_refuses_alternate_object_stores(mirror):
    directory, original = mirror
    (directory / "objects" / "info" / "alternates").write_text("/outside/objects\n")
    cfg = settings({URL: str(directory)})
    with pytest.raises(GitMirrorError, match="GIT_MIRROR_SOURCE_UNAVAILABLE"):
        await fetch_git_mirror_file(cfg, URL, original, "README.md")


def test_git_mirror_config_requires_explicit_https_key_and_absolute_path(tmp_path):
    for mirrors in (
        {"http://git.example/project.git": str(tmp_path)},
        {"https://user:token@git.example/project.git": str(tmp_path)},
        {"https://git.example/project.git?key=token": str(tmp_path)},
        {URL: "relative"},
        {URL: str(Path(tmp_path) / ".." / "other.git")},
    ):
        with pytest.raises(ValidationError):
            settings(mirrors)
