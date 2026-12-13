"""Exercise the installed Git client's configured branch and immutable evidence reads."""

from base64 import b64encode
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
from shutil import which
import ssl
import subprocess
import sys
from threading import Thread

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.x509.oid import NameOID
import pytest

from srv.quality import repository_checkout
from srv.quality.repository_checkout import (
    RepositoryCheckoutError,
    inspect_repository,
    validate_repository_destination,
)

HTTPS = "https://git.example.test"
SSH = "ssh://git@git.example.test:2222/team/project.git"
HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILSahfXl8iQygJWp4TniQeV3DKVQXsDH7qcvftKnZYvd"
SSH_HOSTS = {"git.example.test:2222": HOST_KEY}
SSH_KEY = "synthetic-private-key-that-must-not-appear-in-evidence"


def configuration(url=SSH, branch="feature/evidence", auth="SSH_KEY"):
    """Build settings for the synthetic repository."""
    return {"url": url, "branch": branch, "auth": auth, "role": "SOURCE"}


@pytest.mark.parametrize(
    "url,branch,auth",
    [
        ("file:///etc/project", "main", "NONE"),
        ("ext::git-upload-pack /project", "main", "NONE"),
        ("http://git.example.test/project.git", "main", "NONE"),
        (HTTPS + ".other/project.git", "main", "NONE"),
        (HTTPS + ":444/project.git", "main", "NONE"),
        ("https://user:secret@git.example.test/project.git", "main", "HTTPS_TOKEN"),
        (HTTPS + "/project.git?token=secret", "main", "HTTPS_TOKEN"),
        (HTTPS + "/project.git", "--upload-pack", "NONE"),
        (HTTPS + "/project.git", "@{u}", "NONE"),
        (HTTPS + "/project.git", "head:refs/tags/tag", "NONE"),
        (HTTPS + "/project.git", "refs/heads/main", "NONE"),
        (HTTPS + "/project.git", "main", "SSH_KEY"),
        (SSH, "main", "HTTPS_TOKEN"),
        (SSH.replace(":2222", ""), "main", "SSH_KEY"),
        (SSH.replace("git@", "git:secret@"), "main", "SSH_KEY"),
        (SSH + "%0a", "main", "SSH_KEY"),
    ],
)
def test_destination_rejects_unapproved_origins_auth_and_branch_operators(url, branch, auth):
    """An unapproved destination or invalid branch cannot reach the transport."""
    with pytest.raises(ValueError):
        validate_repository_destination(
            configuration(url, branch, auth), https_origins=[HTTPS], ssh_hosts=SSH_HOSTS
        )


def test_destination_approves_exact_https_origin_and_ssh_port():
    """An exact effective HTTPS origin or pinned SSH port is sufficient."""
    validate_repository_destination(
        configuration(
            HTTPS.upper().replace("HTTPS", "https") + ":443/team/project.git", auth="NONE"
        ),
        https_origins=[HTTPS],
        ssh_hosts=SSH_HOSTS,
    )
    validate_repository_destination(configuration(), https_origins=[HTTPS], ssh_hosts=SSH_HOSTS)


@pytest.mark.parametrize(
    "entry", ["http://git.example.test:443", HTTPS + "/private", "https://user@git.example.test"]
)
def test_destination_requires_an_actual_https_origin_entry(entry):
    """A similarly spelled non-origin entry cannot authorize credential delivery."""
    with pytest.raises(ValueError):
        validate_repository_destination(
            configuration(HTTPS + "/team/project.git", auth="NONE"),
            https_origins=[entry],
            ssh_hosts=SSH_HOSTS,
        )


def git(directory, *arguments):
    """Prepare the local upstream with the installed Git binary."""
    return (
        subprocess.check_output(
            ["git", "-C", str(directory), *arguments], stderr=subprocess.DEVNULL, timeout=10
        )
        .decode()
        .strip()
    )


@pytest.fixture(name="remote")
def _remote(tmp_path, monkeypatch):
    """Run Git upload-pack against a fixture repository using a local SSH stand-in."""
    work = tmp_path.resolve() / "project"
    work.mkdir()
    git(work, "init", "-q", "-b", "main")
    git(work, "config", "user.name", "VeriQ Test")
    git(work, "config", "user.email", "veriq@example.test")
    git(work, "config", "commit.gpgsign", "false")
    (work / "README.md").write_text("Default branch\n")
    git(work, "add", "README.md")
    git(work, "commit", "-qm", "Default branch")
    git(work, "checkout", "-qb", "feature/evidence")
    (work / "README.md").write_text(f"Selected branch\ntoken=private\n{SSH_KEY}\n")
    (work / "binary.dat").write_bytes(b"binary\x00")
    (work / "large.md").write_bytes(b"x" * (256 * 1024 + 1))
    (work / "link.md").symlink_to("README.md")
    (work / "notes").mkdir()
    (work / "notes" / "release.md").write_text("Pinned release note\n")
    git(work, "add", ".")
    git(work, "commit", "-qm", "Branch evidence")
    git(work, "tag", "tag-only")
    git(work, "checkout", "-q", "main")

    # Exercise Git's SSH protocol through the real upload-pack, using a local stand-in for OpenSSH.
    ssh = tmp_path / "ssh"
    ssh.write_text(
        f"#!{sys.executable}\n"
        "import os, sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "assert os.environ.get('SSH_AUTH_SOCK') is None\n"
        "assert 'StrictHostKeyChecking=yes' in args\n"
        "assert 'IdentityAgent=none' in args\n"
        "assert 'IdentitiesOnly=yes' in args\n"
        "assert 'git@git.example.test' in args\n"
        "assert args[-1] == \"git-upload-pack '/team/project.git'\"\n"
        f"assert Path(args[args.index('-i') + 1]).read_text().strip() == {SSH_KEY!r}\n"
        "assert Path(args[args.index('-i') + 1]).stat().st_mode & 0o077 == 0\n"
        "known_hosts = next(v.split('=', 1)[1] for v in args if v.startswith('UserKnownHostsFile='))\n"
        f"assert Path(known_hosts).read_text() == '[git.example.test]:2222 {HOST_KEY}\\n'\n"
        f"os.execv({which('git')!r}, ['git', 'upload-pack', {str(work)!r}])\n"
    )
    ssh.chmod(0o700)
    monkeypatch.setattr(
        repository_checkout, "which", lambda name: str(ssh) if name == "ssh" else which(name)
    )
    monkeypatch.setenv("SSH_AUTH_SOCK", "/unexpected-agent")
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "url.ext::false.insteadOf")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", SSH)
    return work


async def inspect(
    directory, *, path=None, branch="feature/evidence", start_line=1, expected_commit=None
):
    """Inspect the fixture repository with its workspace credential."""
    return await inspect_repository(
        configuration(branch=branch),
        SSH_KEY,
        directory=directory,
        https_origins=[HTTPS],
        ssh_hosts=SSH_HOSTS,
        path=path,
        start_line=start_line,
        expected_commit=expected_commit,
    )


async def test_checkout_lists_regular_files_and_redacts_excerpt(remote, tmp_path):
    """Expose regular paths and a redacted README at the selected branch."""
    directory = tmp_path.resolve() / "scope" / "source"
    expected = git(remote, "rev-parse", "refs/heads/feature/evidence")
    result = await inspect(directory)
    assert result == {
        "commit": expected,
        "files": ["README.md", "binary.dat", "large.md", "notes/release.md"],
        "path": "README.md",
        "excerpt": "Selected branch\ntoken=***\n***",
        "startLine": 1,
        "endLine": 3,
    }
    assert not any(directory.iterdir())


async def test_checkout_pins_requested_blob_at_each_branch_snapshot(remote, tmp_path):
    """Read the fixed tip and reject a later explicit read when the branch moves."""
    directory = tmp_path.resolve() / "scope"
    first = await inspect(directory, path="notes/release.md")
    assert first["excerpt"] == "Pinned release note"
    pinned = await inspect(directory, path="notes/release.md", expected_commit=first["commit"])
    assert pinned == first
    git(remote, "checkout", "-q", "feature/evidence")
    (remote / "notes" / "release.md").write_text("Updated release note\n")
    git(remote, "commit", "-qam", "Advance the feature branch")
    with pytest.raises(RepositoryCheckoutError, match="^GIT_REPOSITORY_REVISION_CHANGED$"):
        await inspect(directory, path="notes/release.md", expected_commit=first["commit"])
    second = await inspect(directory, path="notes/release.md")
    assert second["commit"] == git(remote, "rev-parse", "HEAD")
    assert second["commit"] != first["commit"]
    assert second["excerpt"] == "Updated release note"


async def test_checkout_rejects_non_commit_expectation_before_transport(tmp_path):
    """A ref or revision expression cannot serve as an exact commit expectation."""
    directory = tmp_path.resolve() / "scope"
    with pytest.raises(RepositoryCheckoutError, match="^GIT_REPOSITORY_INVALID_SELECTION$"):
        await inspect(directory, path="notes/release.md", expected_commit="HEAD~1")
    assert not directory.exists()


async def test_checkout_cites_selected_lines_after_the_first_excerpt(remote, tmp_path):
    """Source line selections preserve indentation and can reach beyond the initial cap."""
    git(remote, "checkout", "-q", "feature/evidence")
    (remote / "notes" / "release.md").write_bytes(
        b"x" * 4096 + b"\r\n\r\n  Selected release note\r\nFinal line\r\n"
    )
    git(remote, "commit", "-qam", "Extend the release notes")
    directory = tmp_path.resolve() / "scope"
    path = "notes/release.md"
    first = await inspect(directory, path=path)
    later = await inspect(directory, path=path, start_line=3)
    assert first["excerpt"] == "x" * 2048
    assert (first["startLine"], first["endLine"]) == (1, 1)
    assert later["commit"] == first["commit"]
    assert later["path"] == path
    assert later["excerpt"] == "  Selected release note\nFinal line"
    assert (later["startLine"], later["endLine"]) == (3, 4)


@pytest.mark.parametrize("start_line,error", [(0, "INVALID_SELECTION"), (2, "FILE_UNAVAILABLE")])
@pytest.mark.usefixtures("remote")
async def test_checkout_rejects_unavailable_start_lines(tmp_path, start_line, error):
    """Reject line zero and starts beyond the end of an explicit file."""
    with pytest.raises(RepositoryCheckoutError, match=f"^GIT_REPOSITORY_{error}$"):
        await inspect(tmp_path.resolve() / "scope", path="notes/release.md", start_line=start_line)


@pytest.mark.parametrize(
    "path", ["link.md", "binary.dat", "large.md", "missing.md", "../README.md"]
)
@pytest.mark.usefixtures("remote")
async def test_checkout_never_returns_unsafe_or_unavailable_blobs(tmp_path, path):
    """Reject traversal, symlinks, binary, oversized and missing blobs."""
    directory = tmp_path.resolve() / "scope"
    with pytest.raises(
        RepositoryCheckoutError, match=r"GIT_REPOSITORY_(?:INVALID_SELECTION|FILE_UNAVAILABLE)"
    ):
        await inspect(directory, path=path)
    if directory.exists():
        assert not any(directory.iterdir())


@pytest.mark.usefixtures("remote")
async def test_checkout_rejects_tag_without_same_named_branch(tmp_path):
    """A tag does not satisfy the configured exact branch."""
    directory = tmp_path.resolve() / "scope"
    with pytest.raises(RepositoryCheckoutError, match="GIT_REPOSITORY_SOURCE_UNAVAILABLE"):
        await inspect(directory, branch="tag-only")
    assert not any(directory.iterdir())


@pytest.mark.usefixtures("remote")
async def test_checkout_rejects_a_link_in_the_private_directory_path(tmp_path):
    """A symlink in the checkout location cannot redirect its writes."""
    real = tmp_path.resolve() / "existing"
    real.mkdir(mode=0o700)
    alias = tmp_path.resolve() / "alias"
    alias.symlink_to(real, target_is_directory=True)
    with pytest.raises(RepositoryCheckoutError, match="GIT_REPOSITORY_SOURCE_UNAVAILABLE"):
        await inspect(alias / "scope")
    assert not any(real.iterdir())


@pytest.fixture(name="https_redirect")
def _https_redirect(tmp_path, monkeypatch):
    """Expose a loopback TLS endpoint that records the discovery request."""
    requests = []

    class Redirect(BaseHTTPRequestHandler):
        """Capture the request and offer an unexpected redirect."""

        # The standard HTTP handler dispatches requests by the exact method name.
        # pylint: disable-next=invalid-name
        def do_GET(self):
            """Respond to the first Git discovery request with a redirect."""
            requests.append((self.path, self.headers.get("Authorization")))
            self.send_response(302)
            self.send_header("Location", "/unexpected")
            self.end_headers()

        def log_message(self, *_args):
            pass

    try:
        server = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    except PermissionError:
        pytest.skip("Loopback TLS is unavailable in the filesystem sandbox")
    with server:
        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
        now = datetime.now(timezone.utc)
        certificate = (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .add_extension(
                x509.SubjectAlternativeName([x509.IPAddress(ip_address("127.0.0.1"))]), False
            )
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
            .sign(key, SHA256())
        )
        cert_path = tmp_path / "local-cert.pem"
        cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
        key_path = tmp_path / "local-key.pem"
        key_path.write_bytes(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert_path, key_path)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        # Only this fixture trusts its synthetic TLS certificate.
        # pylint: disable-next=protected-access
        monkeypatch.setitem(repository_checkout._GIT_ENV, "GIT_SSL_CAINFO", str(cert_path))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"https://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


async def test_https_token_stays_with_the_approved_origin_request(https_redirect, tmp_path):
    """Send the token to the allowlisted TLS origin and stop at its redirect."""
    origin, requests = https_redirect
    directory = tmp_path.resolve() / "scope"
    secret = "fixture-token-no-output"
    config = configuration(origin + "/repo.git", auth="HTTPS_TOKEN") | {"username": "fixture"}
    with pytest.raises(RepositoryCheckoutError, match="^GIT_REPOSITORY_SOURCE_UNAVAILABLE$"):
        await inspect_repository(
            config, secret, directory=directory, https_origins=[origin], ssh_hosts={}
        )

    header = "Basic " + b64encode(f"fixture:{secret}".encode()).decode()
    assert requests == [("/repo.git/info/refs?service=git-upload-pack", header)]
    assert not any(directory.iterdir())
