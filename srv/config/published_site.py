"""Validate the installed package's static inventory and restrict public files and SPA routes."""

from dataclasses import dataclass
import hashlib
from importlib import resources
import json
import mimetypes
from pathlib import Path, PurePosixPath
import re
from typing import Any

from jsonschema import ValidationError

from srv import __version__
from srv.config.settings import Settings
from srv.core.validation import validate_api
from srv.release_support import TRACE_VIEWER_DOCUMENTS, guide_documents

# These paths correspond to explicit routes in ConsoleApp; the client's asterisk error page is not interpreted as
# permission for arbitrary server deep links. Adding a frontend route requires updating this table and the real HTTP
# refresh test together. Query strings are split off by the HTTP layer, so report filters and invitation parameters do
# not need to widen the path match. Directory suffixes, arbitrary extensions, and page subpaths do not automatically
# gain SPA entry eligibility.
SPA_PATHS = (
    "/",
    "/setup",
    "/login",
    "/reset",
    "/reset/confirm",
    "/account",
    "/component-preview",
    "/errors/404",
    "/errors/500",
    "/errors/503",
    "/errors/coming-soon",
    "/errors/maintenance",
    "/error-404",
    "/error-500",
    "/error-503",
    "/coming-soon",
    "/maintenance",
    "/admin/users",
    "/workspaces",
    "/runtimes",
    "/resources",
    "/resources/element-catalogs",
    "/resources/datasets",
    "/resources/fixtures",
    "/resources/assertion",
    "/resources/environments",
    "/resources/flows",
    "/resources/cases",
    "/resources/requirements",
    "/quality/manual-tests",
    "/quality/dashboard",
    "/quality/test-defects",
    "/resources/suites",
    "/ai/generation-analysis",
    "/ai/history",
    "/reports",
    "/reports/audit",
    "/notifications",
    "/integrations/mcp/review",
    "/execution-plans",
    "/invitations/accept",
)
# Detail entries match only a single standard UUID segment, so arbitrary subpaths do not inherit list-page eligibility
# and the request path is not passed to the file handler.
SPA_RESOURCE_DETAIL_PATTERN = (
    r"/resources/(?:element-catalogs|datasets|fixtures|assertion|environments|flows|cases|suites)"
    r"/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
)


@dataclass(frozen=True)
class PublishedSite:
    """A validated installation-package description that passes the root directory, public files.

    Build identity to the static handler.

    root always comes from the Python package, not the working directory or artifact directory. public_files contains
    only manifest outputs and fixed entries, excluding internal release metadata. build_info has passed the existing
    public DTO validation and contains no runtime configuration. The description is created at startup and does not
    widen the file set while handling requests. The fixed root means a change in the current working directory cannot
    change the static source. public_files uses relative paths and cannot carry artifact storage's absolute addresses.
    frozenset prevents the handler from accidentally appending temporary generated files. Hidden files in the full
    inventory participate only in validation and do not enter this set. Metadata preserves the manifest's exact byte
    identity and is not regenerated at response time. This object does not hold database, session, credential, or
    writable storage handles.
    """

    root: Path
    public_files: frozenset[str]
    build_info: dict[str, Any]
    public_digests: dict[str, str]
    guide_documents: frozenset[str]


def _published_file(root: Path, relative: str) -> Path:
    """Check the raw components of a publish path and reject any symlink component; dot segments, backslashes.

    Remaining escapes must not become a different path downstream; startup and every file request reuse this check to
    close the two-stage interpretation gap.

    Do not call resolve before authorization, because that would lose symlink and raw dot-segment information. Parent
    directories of the root are also checked for links, preventing the whole package resource directory from being
    redirected. Only regular files are accepted; directories and devices cannot become manifest-servable objects.
    Relative paths are checked segment by segment on POSIX separators, rejecting leading, trailing, or repeated slashes.
    Dot segments must be rejected before Path normalization, otherwise the original intent is lost. Percent signs cannot
    be left for other layers to keep decoding. Colons are excluded to rule out platform drive and alternate data stream
    path expressions. Query and fragment belong to URL metadata and must not mix into inventory filenames. Check all
    parent paths so the package resource root itself cannot become a directory link. Regular-file existence also
    excludes device, socket, and directory entries.
    """
    parts = relative.split("/")
    if not relative or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("Invalid published path")
    if any(character in relative for character in ("\\", "%", "\x00", "?", "#", ":")):
        raise ValueError("Invalid published path")
    target = root.joinpath(*parts)
    if any(path.is_symlink() for path in (target, *target.parents)) or not target.is_file():
        raise ValueError("Published file is missing or linked")
    return target


def _verified_inventory(root: Path, inventory: dict[str, Any]) -> dict[str, str]:
    """Verify each declared path, its digest and byte length before trusting the inventory."""
    published: dict[str, str] = {}
    # The full inventory covers copied public files and workers not referenced by Vite, verifying exact byte hashes
    # and lengths item by item; duplicate entries or extra fields are forbidden so different release tools interpret
    # the same manifest identically. The two identity metadata files are not listed in their own inventory,
    # eliminating the circular dependency between the manifest hash and the build information. bool is not a valid
    # length, even though Python's integer subclass relationship would let a plain isinstance check accept it.
    for entry in inventory["files"]:
        if not isinstance(entry, dict) or set(entry) != {"path", "sha256", "sizeBytes"}:
            raise ValueError("Invalid static inventory entry")
        relative, digest, size = entry["path"], entry["sha256"], entry["sizeBytes"]
        if (
            not isinstance(relative, str)
            or relative in published
            or relative in {"static-manifest.json", "build-info.json"}
        ):
            raise ValueError("Invalid or duplicate static inventory path")
        if (
            not isinstance(digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", digest)
            or not isinstance(size, int)
            or isinstance(size, bool)
            or size < 0
        ):
            raise ValueError("Invalid static inventory digest or size")
        content = _published_file(root, relative).read_bytes()
        if len(content) != size or hashlib.sha256(content).hexdigest() != digest:
            raise ValueError("Static inventory content mismatch")
        published[relative] = digest
    if not {"index.html", ".vite/manifest.json"} <= published.keys():
        raise ValueError("Required static inventory entry is missing")
    return published


def _verify_vite_manifest(root: Path, published: dict[str, str]) -> None:
    """Check the entry and every chunk reference against the verified file inventory."""
    manifest = json.loads(_published_file(root, ".vite/manifest.json").read_bytes())
    if (
        not isinstance(manifest, dict)
        or not isinstance(manifest.get("index.html"), dict)
        or manifest["index.html"].get("isEntry") is not True
    ):
        raise ValueError("Vite index entry is missing or invalid")
    # The module graph is still used to check the entry and import closure, but it does not define the full
    # inventory, avoiding omission of copied public files; all graph outputs must fall within the file set whose
    # bytes are already verified, not merely satisfy the graph syntax. Lazy-loaded references point to manifest
    # keys, while CSS and assets references point directly to output paths. An empty graph, a missing entry, or a
    # dangling chunk cannot be a startable formal console.
    for entry in manifest.values():
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("file"), str)
            or entry["file"] not in published
        ):
            raise ValueError("Invalid Vite entry")
        for field in ("css", "assets", "imports", "dynamicImports"):
            values = entry.get(field, [])
            if not isinstance(values, list) or any(not isinstance(value, str) for value in values):
                raise ValueError("Invalid Vite references")
            allowed = manifest if field in {"imports", "dynamicImports"} else published
            if any(value not in allowed for value in values):
                raise ValueError("Missing Vite reference")


def _public_site(root: Path, published: dict[str, str], info: dict[str, Any]) -> PublishedSite:
    """Construct the public file projection after validating every allowed HTML document."""
    # The inventory includes hidden build files for diagnostic verification, but they are not public URLs. HTML
    # is restricted to the console, bundled Trace Viewer, and cataloged help documents.
    # Raw reports and import evidence
    # stay within the separate storage
    # boundary of the authenticated artifact API. The runtime allowlist is filtered from the full inventory and does
    # not gain privileges based on MIME, request Accept, or new files on disk. metadata is always projected by a
    # dedicated endpoint and cannot be read as a raw file through a static URL.
    public = {
        path
        for path in published
        if not any(part.startswith(".") for part in PurePosixPath(path).parts)
    }
    # The entry allowlist is exact; suffix comparison is case-insensitive and covers
    # XHTML. Additional MIME aliases use the standard library mapping, so the host type table cannot turn copied
    # evidence into an active page. Compressed files are served as gzip or octet-stream, not as the underlying
    # inferred HTML MIME type. Standard HTML suffixes are still rejected explicitly rather than relying on the host
    # registering a complete default type table. MIME comparison first takes the media type body before the
    # semicolon and strips surrounding whitespace; parameters such as charset and case cannot disguise an active
    # HTML document as another type.
    published_guides = guide_documents(root, published)
    for path in public - ({"index.html"} | TRACE_VIEWER_DOCUMENTS | published_guides):
        mime_type, encoding = mimetypes.guess_type(path)
        if PurePosixPath(path).suffix.lower() in {
            ".html",
            ".htm",
            ".shtml",
            ".xhtml",
            ".xht",
        } or (
            encoding is None
            and (mime_type or "").partition(";")[0].strip().lower()
            in {"text/html", "application/xhtml+xml"}
        ):
            raise ValueError("Non-entry HTML in static inventory")
    return PublishedSite(
        root,
        frozenset(public),
        info,
        {path: published[path] for path in public},
        published_guides,
    )


def load_published_site(settings: Settings) -> PublishedSite | None:
    """In formal mode, load the package static manifest before application assembly and verify the entry.

    Dependency files, and build identity; missing or invalid content yields one actionable English startup error;
    development mode does not require release resources at all.

    The full inventory hash binds the raw bytes and does not re-serialize JSON to change release identity. The build
    version must equal the service package version, preventing a mismatched frontend and backend from still reporting
    success. The inventory verifies hash and length item by item, and the Vite module graph additionally verifies the
    entry and import references. Preflight runs only for production; editable development installs do not depend on
    frontend resources. The inventory schemaVersion is pinned exactly to 1.0, and unknown versions are not guessed as
    compatible. Each inventory entry is limited to the three fields path, sha256, and sizeBytes. The published
    description is constructed only after all files are verified, so failures leave no partial allowlist. Directory
    scanning checks closure but cannot replace publish-input authorization. Both the module-graph output and dynamic
    imports must be found in the full inventory. Extra fields in the build information are rejected by the existing DTO.
    The unified outer error preserves the original cause but does not include configuration values. These checks verify
    installed-file consistency and do not replace release signatures or CI commit proof.
    """
    if settings.environment == "development":
        return None
    try:
        root = Path(str(resources.files("srv").joinpath("static", "dist")))
        raw = _published_file(root, "static-manifest.json").read_bytes()
        inventory = json.loads(raw)
        info = json.loads(_published_file(root, "build-info.json").read_bytes())
        validate_api("BuildInfoDTO", info)
        if (
            info["version"] != __version__
            or info["staticManifestHash"] != hashlib.sha256(raw).hexdigest()
        ):
            raise ValueError("Build identity does not match package")
        if (
            not isinstance(inventory, dict)
            or set(inventory) != {"schemaVersion", "files"}
            or inventory["schemaVersion"] != "1.0"
            or not isinstance(inventory["files"], list)
        ):
            raise ValueError("Invalid static inventory")
        published = _verified_inventory(root, inventory)
        # Scanning the installation directory can only verify the published file set and cannot automatically add scan
        # results to the public allowlist; stale hash resources and unlisted workers both indicate the release directory
        # was not fully cleaned and should be rejected before startup. Symlinks of each component are rejected by the
        # same file-path check, and linked directories are additionally rejected during the scan. The two internal
        # metadata files are the only regular files allowed to be absent from the inventory.
        actual = set()
        for candidate in root.rglob("*"):
            if candidate.is_symlink():
                raise ValueError("Linked static package entry")
            if candidate.is_file():
                actual.add(candidate.relative_to(root).as_posix())
        if actual != published.keys() | {"static-manifest.json", "build-info.json"}:
            raise ValueError("Unlisted static package file")
        _verify_vite_manifest(root, published)
        return _public_site(root, published, info)
    except (OSError, ValueError, TypeError, ValidationError) as error:
        raise ValueError(
            "Production static package is incomplete or invalid; rebuild and reinstall the frontend-enabled VeriQ wheel"
        ) from error
