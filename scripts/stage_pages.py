"""Stage the homepage and the cataloged Web help for the GitHub Pages upload."""

import argparse
from pathlib import Path
import shutil
import json
import re
import stat
from tempfile import TemporaryDirectory

_GUIDE_INDEX = "guides/index.html"
_GUIDE_CATALOG = "guides/browser/catalog.json"
_GUIDE_ASSETS = {
    _GUIDE_INDEX,
    _GUIDE_CATALOG,
    "guides/guide.css",
    "guides/guide.js",
    "guides/index.js",
}


def browser_guide_files(root: Path) -> frozenset[str]:
    """Read the browser catalog and return the fixed assets and registered article paths."""
    catalog_path = root / _GUIDE_CATALOG
    safe_path(catalog_path)
    catalog = json.loads(catalog_path.read_bytes())
    if not isinstance(catalog, list) or not catalog:
        raise ValueError("Invalid browser guide catalog")
    expected = set(_GUIDE_ASSETS)
    for group in catalog:
        if (
            not isinstance(group, dict)
            or not isinstance(group.get("pages"), list)
            or not group["pages"]
        ):
            raise ValueError("Invalid browser guide group")
        for page in group["pages"]:
            identifier = page.get("id") if isinstance(page, dict) else None
            if not isinstance(identifier, str) or not re.fullmatch(
                r"[a-z][a-z0-9-]{0,79}", identifier
            ):
                raise ValueError("Invalid browser guide identifier")
            path = f"guides/browser/{identifier}.html"
            if path in expected:
                raise ValueError("Duplicate browser guide document")
            expected.add(path)
    return frozenset(expected)


def safe_path(path: Path) -> None:
    """Check the target and parent directories level by level, rejecting any symlink component and special node.

    Allowing a not-yet-created regular target; the caller must first constrain the root directory and relative path, and
    must not mistake this function for write authorization at arbitrary locations.

    Missing parents may be created by a protected build directory. Existing nodes may only be regular files and
    directories. FIFOs, devices, and sockets cannot enter the copy or hashing flow.
    """
    for candidate in (path, *path.parents):
        if candidate.is_symlink():
            raise ValueError("Unsafe linked release path")
        if candidate.exists() and not (
            candidate.is_dir() or stat.S_ISREG(candidate.stat().st_mode)
        ):
            raise ValueError("Unsafe special release path")


def files(root: Path) -> dict[str, Path]:
    """Enumerate all regular files in the directory and preserve POSIX relative paths, rejecting links.

    Dangerous URL characters, and dot segments; hidden build material is also included in the inventory, so outputs
    outside the module graph are not omitted by filter rules.

    Sorting ensures identical input produces stable inventory bytes. Directories themselves do not become inventory
    entries but must still pass the safety check. Empty directories carry no runtime code and do not affect the complete
    file closure.
    """
    safe_path(root)
    if not root.is_dir():
        raise ValueError("Missing frontend directory")
    result: dict[str, Path] = {}
    for path in sorted(root.rglob("*")):
        safe_path(path)
        relative = path.relative_to(root).as_posix()
        if any(c in relative for c in ("\\", "%", "\x00", "?", "#", ":")):
            raise ValueError("Unsafe release filename")
        if path.is_file():
            result[relative] = path
    return result


HOMEPAGE_FILES = {
    "index.html",
    "assets/site/theme.js",
    "assets/site/home.js",
    "assets/site/copy.js",
    "assets/screenshots/dashboard-en-light.svg",
    "assets/screenshots/dashboard-en-dark.svg",
    "assets/screenshots/dashboard-zh-light.svg",
    "assets/screenshots/dashboard-zh-dark.svg",
    "apps/web/src/styles/fonts/outfit-latin.woff2",
    "apps/web/src/styles/fonts/OFL.txt",
    "assets/site/home.css",
    "assets/branding/veriq-logo.svg",
}


def stage_pages(source: Path, output: Path) -> None:
    """Copy from a checked-out tree and expose the output only after checking its inventory."""
    safe_path(output)
    if output.exists():
        raise ValueError(f"Pages output already exists: {output}")
    expected = HOMEPAGE_FILES | browser_guide_files(source)
    with TemporaryDirectory(dir=output.parent) as temporary:
        site = Path(temporary) / "site"
        for name in sorted(expected):
            origin = source / name
            safe_path(origin)
            target = site / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(origin, target)
        if files(site).keys() != expected:
            raise ValueError("Staged Pages inventory differs from the catalog and homepage files")
        site.rename(output)
    print("\n".join(sorted(expected)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, nargs="?", default=Path("_site"))
    try:
        stage_pages(Path.cwd(), parser.parse_args().output.absolute())
    except (OSError, ValueError) as error:
        parser.exit(1, f"Cannot stage Pages: {error}\n")
