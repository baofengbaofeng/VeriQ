"""Stage the homepage and the cataloged Web help for the GitHub Pages upload."""

import argparse
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# Load release inventory checks from the checkout being staged.
from srv import release_support  # pylint: disable=wrong-import-position

HOMEPAGE_FILES = {
    "index.html",
    "assets/site/theme.js",
    "assets/site/home.js",
    "assets/site/copy.js",
    "assets/screenshots/dashboard-en-light.svg",
    "assets/screenshots/dashboard-en-dark.svg",
    "assets/screenshots/dashboard-zh-light.svg",
    "assets/screenshots/dashboard-zh-dark.svg",
    "web/src/styles/fonts/outfit-latin.woff2",
    "web/src/styles/fonts/OFL.txt",
    "assets/site/home.css",
    "assets/branding/veriq-logo.svg",
}


def stage_pages(source: Path, output: Path) -> None:
    """Copy from a checked-out tree and expose the output only after checking its inventory."""
    release_support.safe_path(output)
    if output.exists():
        raise ValueError(f"Pages output already exists: {output}")
    expected = HOMEPAGE_FILES | release_support.browser_guide_files(source)
    with TemporaryDirectory(dir=output.parent) as temporary:
        site = Path(temporary) / "site"
        for name in sorted(expected):
            origin = source / name
            release_support.safe_path(origin)
            target = site / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(origin, target)
        if release_support.files(site).keys() != expected:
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
