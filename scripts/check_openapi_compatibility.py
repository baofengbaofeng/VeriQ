"""Compare the current OpenAPI document and its schema references with a Git baseline."""

from argparse import ArgumentParser
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit


def verify_references(document: Path, root: Path, visited: set[Path]) -> None:
    """Verify the schema graph through relative references, rejecting network and out-of-scope paths.

    The visited set ends cycles that reference the same document.
    """
    document = document.resolve()
    if not document.is_relative_to(root):
        raise ValueError(f"Schema document escapes the contract directory: {document.name}")
    if document in visited:
        return
    visited.add(document)
    pending = [json.loads(document.read_bytes())]
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            for name, ref in value.items():
                if name not in {"$ref", "$dynamicRef"} or not isinstance(ref, str):
                    continue
                address = urlsplit(ref)
                path = Path(unquote(address.path))
                target = (document.parent / path).resolve()
                if (
                    address.scheme
                    or address.netloc
                    or path.is_absolute()
                    or not target.is_relative_to(root)
                ):
                    raise ValueError(
                        f"Schema reference escapes the contract directory in {document.name}"
                    )
                if address.path:
                    verify_references(target, root, visited)
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)


def main() -> int:
    """Bundle the Git baseline and current contracts separately, then return oasdiff's compatibility exit status."""
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("base", nargs="?", default="HEAD", help="baseline Git revision")
    parser.add_argument("--control", action="store_true")
    args = parser.parse_args()
    oasdiff = shutil.which("oasdiff")
    if oasdiff is None:
        parser.error("oasdiff is required: go install github.com/oasdiff/oasdiff@v1.41.0")
    root = Path(__file__).resolve().parents[1]
    contracts = Path("contracts" if args.control else "packages/contracts")
    commit = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", f"{args.base}^{{commit}}"],
        cwd=root,
        text=True,
    ).strip()
    with tempfile.TemporaryDirectory(prefix="veriq-openapi-") as directory:
        archive = subprocess.check_output(
            [
                "git",
                "archive",
                commit,
                str(contracts / "openapi"),
                str(contracts / "schemas"),
            ],
            cwd=root,
        )
        subprocess.run(["tar", "-xf", "-", "-C", directory], input=archive, check=True)
        bundle_script = root / "packages/contracts/scripts/bundle-openapi.mjs"
        bundled = []
        for name, tree in (("base", Path(directory)), ("revision", root)):
            document = tree / contracts / ("openapi/v1/openapi.yaml" if args.control else "openapi/platform.yaml")
            verify_references(document, (tree / contracts).resolve(), set())
            output = Path(directory) / f"{name}.json"
            subprocess.run(["node", str(bundle_script), str(document), str(output)], check=True)
            bundled.append(str(output))
        result = subprocess.run(
            [
                oasdiff,
                "breaking",
                "--allow-external-refs=false",
                "--fail-on",
                "ERR",
                *bundled,
            ],
            cwd=root,
            check=False,
        )
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
