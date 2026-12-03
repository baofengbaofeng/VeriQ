"""ResourceRepository reads resources, drafts, versions, jobs, and inline artifacts.

The scope is an authorized WorkspaceScope. Write paths must first hold the installation row-lock
guard. All queries include workspace_id;
artifact reads verify sha256, length, and non-expiry. The store writes INLINE content-addressed; an
unexpired object in an external backend is retired before pinning inline bytes, preventing both
backends from pointing at the same digest.
"""

from typing import Protocol


class InlineArtifact(Protocol):
    """Expose inline artifact content and length through read-only properties for workspace-scoped checks."""

    @property
    def content(self) -> bytes:
        """Return raw bytes that passed sha256 verification.

        Do not assume writability; the InlineArtifact.content path must obey Workspace scope.
        """
        ...

    @property
    def size_bytes(self) -> int:
        """Return the byte count matching content length for manifest cross-checks.

        The InlineArtifact.size_bytes path must obey Workspace scope.
        """
        ...
