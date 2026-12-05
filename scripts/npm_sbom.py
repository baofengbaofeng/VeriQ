"""Build the frontend dependency SBOM from pnpm's production dependency tree and actual installed package metadata.

The CycloneDX model generates and validates the standard format. The report explicitly describes the pre-bundling
closure and does not misrepresent post-tree-shaking code size as the exact component scope. This module implements
neither version resolution nor lock-file dependency solving. Upstream license and NOTICE texts are copied to the
release directory rather than reduced to SPDX names. The root lock-file digest is saved with the BOM so it corresponds
to the build inputs.
"""

from hashlib import sha256
import json
from typing import Any
from pathlib import Path
import shutil
import subprocess
from release_processes import RunProcess

from cyclonedx.factory.license import LicenseFactory
from cyclonedx.model import Property
from cyclonedx.model.bom import Bom, BomMetaData
from cyclonedx.model.component import Component, ComponentType
from cyclonedx.output import make_outputter
from cyclonedx.schema import OutputFormat, SchemaVersion
from cyclonedx.validation.json import JsonStrictValidator
from packageurl import PackageURL


def npm_sbom(
    root: Path, destination: Path, run_process: RunProcess = subprocess.run
) -> dict[str, Any]:
    """Read the real production dependency closure from pnpm and build CycloneDX components and dependency edges.

    Actual versions and licenses are read per package, missing license metadata fails the build, and upstream
    declaration text is preserved for final release review. Workspace packages use their own real versions and do not
    treat link paths as version numbers. Different versions of the same package become separate components and cannot
    be merged by name. Repeated tree nodes reuse components while dependency edges are still collected from each
    occurrence. pnpm output owns dependency selection, and this module only adapts the standard format.
    """
    tree = json.loads(
        run_process(
            [
                "pnpm",
                "--filter",
                "@veriq/web",
                "list",
                "--prod",
                "--depth",
                "Infinity",
                "--json",
            ],
            cwd=root,
            text=True,
            check=True,
            stdout=subprocess.PIPE,
        ).stdout
    )
    destination.mkdir(parents=True, exist_ok=True)
    components: dict[str, Component] = {}
    edges: dict[str, set[str]] = {}
    license_factory = LicenseFactory()

    def visit(node: dict[str, Any]) -> Component:
        """Map one tree node to one installed package.json, then register only dependency edges for resolved children.

        The file defines component identity and supplies copied licenses. Recursion never guesses missing paths or fills
        vendor information from the network. The package.json path comes from pnpm, not from user business input.
        License texts retain their filenames, and duplicate components are not copied twice.
        """
        directory = Path(node["path"])
        metadata = json.loads((directory / "package.json").read_bytes())
        name, version = metadata["name"], metadata["version"]
        key = name + "@" + version
        if key not in components:
            license_name = metadata.get("license")
            if not isinstance(license_name, str) or not license_name:
                raise ValueError(f"Missing npm license metadata: {name}")
            namespace, _, basename = name.rpartition("/")
            component = Component(
                name=name,
                version=version,
                bom_ref=key,
                licenses=[license_factory.make_from_string(license_name)],
                purl=PackageURL(
                    type="npm",
                    namespace=namespace or None,
                    name=basename,
                    version=version,
                ),
            )
            components[key] = component
            notice_dir = (
                destination / "licenses" / key.replace("/", "-").replace("@", "_")
            )
            notice_dir.mkdir(parents=True)
            for path in directory.iterdir():
                if path.is_file() and path.name.upper().startswith(
                    (
                        "LICENSE",
                        "LICENCE",
                        "COPYING",
                        "NOTICE",
                        "COPYRIGHT",
                        "README",
                        "THIRDPARTYNOTICES",
                    )
                ):
                    shutil.copy2(path, notice_dir / path.name)
            (notice_dir / "metadata.json").write_text(
                json.dumps(
                    {"name": name, "version": version, "license": license_name},
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
        dependencies = [visit(child) for child in node.get("dependencies", {}).values()]
        edges.setdefault(key, set()).update(
            str(child.bom_ref) for child in dependencies
        )
        return components[key]

    main = visit(tree[0])
    main.type = ComponentType.APPLICATION
    bom = Bom(
        components=[item for item in components.values() if item is not main],
        metadata=BomMetaData(component=main),
        properties=[
            Property(
                name="veriq:scope",
                value="Web production dependency closure before bundling; tree shaking may remove code",
            ),
            Property(
                name="veriq:pnpmLockSha256",
                value=sha256((root / "pnpm-lock.yaml").read_bytes()).hexdigest(),
            ),
        ],
    )
    for key, dependencies in edges.items():
        bom.register_dependency(
            components[key], [components[dependency] for dependency in dependencies]
        )
    raw = make_outputter(bom, OutputFormat.JSON, SchemaVersion.V1_6).output_as_string()
    errors = JsonStrictValidator(SchemaVersion.V1_6).validate_str(raw)
    if errors:
        raise ValueError("Generated npm CycloneDX document failed validation")
    (destination / "web-sbom.json").write_text(raw + "\n", encoding="utf-8")
    return {
        "components": len(components),
        "scope": "pre-bundle production dependency closure",
        "sha256": sha256((raw + "\n").encode()).hexdigest(),
    }
