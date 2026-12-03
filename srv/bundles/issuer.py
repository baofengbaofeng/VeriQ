"""Load and verify offline bundle signing material from a private file, sign manifests with the current key.

Provide verifiers a trust set containing historical public keys and revocation state.

Key rotation and revocation re-read disk state after acquiring the lock and then atomically replace the issuer file;
first initialization uses a hard link to avoid overwriting existing material.
"""

import base64
import copy
import fcntl
from contextlib import contextmanager
from collections.abc import Iterator
import json
import os
import re
import stat
from hashlib import sha256
from pathlib import Path
from typing import Any
from uuid import uuid4
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from srv.core.problem import Problem
from srv.core.contracts import validate_schema


class Issuer:
    """Offline Bundle signing authority: load Ed25519 key material from a permission-restricted directory.

    Expose only the public key trust set; the private key exists only in a controlled file, and public() never returns
    privateKey.
    """

    def __init__(self, path: str | Path | None):
        """Load IssuerTrustV1 after verifying directory and file permissions.

        Any permission or fingerprint anomaly maps to ISSUER_UNAVAILABLE; the directory and file must not be group/other
        writable, preventing permissive loading.
        """
        try:
            if not path:
                raise ValueError()
            self.path = Path(path)
            parent = self.path.parent.lstat()
            if not stat.S_ISDIR(parent.st_mode) or parent.st_mode & 0o077:
                raise ValueError()
            with os.fdopen(os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 65536 or info.st_mode & 0o077:
                    raise ValueError()
                self.data = json.loads(stream.read(65537))
            if validate_schema("IssuerTrustV1", self.public()):
                raise ValueError()
            if len({key["keyId"] for key in self.data["keys"]}) != len(self.data["keys"]):
                raise ValueError()
            for key in self.data["keys"]:
                raw = base64.b64decode(key["publicKey"], validate=True)
                if len(raw) != 32 or sha256(raw).hexdigest() != key["fingerprint"]:
                    raise ValueError()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,159}", self.data["issuerId"]):
                raise ValueError()
            self.private = Ed25519PrivateKey.from_private_bytes(
                base64.b64decode(self.data["privateKey"], validate=True)
            )
            public = self.private.public_key().public_bytes_raw()
            active = next(k for k in self.data["keys"] if k["keyId"] == self.data["activeKeyId"])
            if active["publicKey"] != base64.b64encode(public).decode() or active["revoked"]:
                raise ValueError()
        except (OSError, ValueError, KeyError, TypeError, StopIteration):
            raise Problem(
                503, "ISSUER_UNAVAILABLE", "Operator bundle issuer is unavailable"
            ) from None

    @staticmethod
    def key() -> tuple[Ed25519PrivateKey, dict[str, Any]]:
        """Generate a new Ed25519 key pair and public key metadata that can be embedded in the trust set (including.

        Fingerprint and unrevoked marker); keyId uses uuid4 hex and the fingerprint is the public key's SHA-256.
        """
        key = Ed25519PrivateKey.generate()
        raw = key.public_key().public_bytes_raw()
        return key, {
            "keyId": "key_" + uuid4().hex,
            "algorithm": "Ed25519",
            "publicKey": base64.b64encode(raw).decode(),
            "fingerprint": sha256(raw).hexdigest(),
            "revoked": False,
        }

    @staticmethod
    def write(path: Path, data: dict[str, Any], initial: bool = False) -> None:
        """Atomically replace and write signing material with a 0700 directory and temporary file.

        Initial uses link creation to avoid overwriting existing files; fsync the file and directory to reduce
        half-written states from crash windows.
        """
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        info = path.parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
            raise ValueError("Unsafe issuer directory")
        temporary = path.with_name(path.name + "." + uuid4().hex)
        try:
            with os.fdopen(
                os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w"
            ) as stream:
                json.dump(data, stream)
                stream.flush()
                os.fsync(stream.fileno())
            if initial:
                os.link(temporary, path)
            else:
                os.replace(temporary, path)
            directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            temporary.unlink(missing_ok=True)

    @classmethod
    def initialize(cls, path: Path) -> "Issuer":
        """First bootstrap writes issuer material with revision=1 and returns a verified Issuer instance.

        Initial=True creates with link, failing rather than overwriting if it already exists.
        """
        key, public = cls.key()
        cls.write(
            path,
            {
                "issuerId": "issuer_" + uuid4().hex,
                "revision": 1,
                "activeKeyId": public["keyId"],
                "privateKey": base64.b64encode(key.private_bytes_raw()).decode(),
                "keys": [public],
            },
            initial=True,
        )
        return cls(path)

    @contextmanager
    def mutation(self) -> Iterator[None]:
        """Reload the latest snapshot to execute the operator mutation after taking a cross-process exclusive lock.

        Atomically write back on exit; the read path uses the old/new snapshot; reload the disk snapshot while holding
        the lock to avoid rotating from stale in-memory state.

        Operator mutations serialize across processes; outward service relies on atomic old/new snapshot switching and
        does not hold a read lock here.
        """
        fd = os.open(self.path.with_suffix(".lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            fresh = Issuer(self.path)
            self.data, self.private = fresh.data, fresh.private
            yield
            self.write(self.path, self.data)
        finally:
            os.close(fd)

    def rotate(self) -> None:
        """Rotate the active private key within the history limit: append a new public key entry and raise the revision.

        Old keys can still verify until revoked; when key history reaches 100 entries, further rotation is rejected and
        an operations cleanup policy is required.
        """
        with self.mutation():
            if len(self.data["keys"]) >= 100:
                raise ValueError("Issuer key history limit reached")
            key, public = self.key()
            self.data.update(
                activeKeyId=public["keyId"],
                privateKey=base64.b64encode(key.private_bytes_raw()).decode(),
                revision=self.data["revision"] + 1,
            )
            self.data["keys"].append(public)
            self.private = key

    def revoke(self, key_id: str) -> None:
        """Revoke an inactive historical key; the current activeKeyId must first be rotated to prevent a trust vacuum.

        Revoking the active key directly is forbidden, forcing rotate before revoke.
        """
        with self.mutation():
            if key_id == self.data["activeKeyId"]:
                raise ValueError("Rotate before revoking the active key")
            key = next((k for k in self.data["keys"] if k["keyId"] == key_id), None)
            if key is None:
                raise ValueError("Unknown issuer key")
            key["revoked"] = True
            self.data["revision"] += 1

    def public(self) -> dict[str, Any]:
        """Export a distributable copy of the public key trust set.

        Deliberately stripping the privateKey field for devices and offline verification; deep-copy keys so callers
        cannot modify the in-memory trust set.
        """
        return {
            "issuerId": self.data["issuerId"],
            "revision": self.data["revision"],
            "keys": copy.deepcopy(self.data["keys"]),
        }

    def sign(self, manifest: bytes) -> bytes:
        """Sign the Bundle manifest bytes with the current active private key via Ed25519.

        For the export pipeline to attach authoritative proof; the signature bytes are attached to the Bundle manifest
        and verifiers use the public trust set.
        """
        return self.private.sign(manifest)
