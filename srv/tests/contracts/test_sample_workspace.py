"""Sample resources must satisfy the resource-document contract actually used by the server before import.

Covering the installed-package reader and the repository compatibility copy, preventing a missed locator-marker
migration.

Tests read real assets rather than reconstructing a test directory, so package resources not updated after a schema
change directly fail the regression. Tests connect to no database and start no browser.
"""

import copy
import hashlib
import json
from pathlib import Path

from srv.core import contracts
from srv.examples import resources

ROOT = Path(__file__).resolve().parents[3]


def test_sample_documents_follow_current_resource_contract():
    """All resources in the installed package and mirror pass the same contract validation used by the publish entry.

    Point, and both raw byte copies must match the inventory digest provided by the reader.
    """
    sample = resources.sample_package()
    for key in sample["manifest"]["order"]:
        asset = sample["assets"][key]
        assert not contracts.validate_schema("ResourceDocumentV1", asset), key
    for name, digest in sample["sourceInventory"].items():
        canonical = ROOT / "srv/examples/data" / name
        mirror = ROOT / "fixtures/sample-workspace" / name
        assert canonical.read_bytes() == mirror.read_bytes(), name
        assert hashlib.sha256(canonical.read_bytes()).hexdigest() == digest, name
        if name != "manifest.json":
            assert not contracts.validate_schema(
                "ResourceDocumentV1", json.loads(mirror.read_bytes())
            )


def test_sample_catalog_rejects_legacy_locator_discriminator():
    """An old locator kind must be rejected by the actual server contract even if it retains a valid catalog key.

    Preventing an accidental compatibility alias from breaking already-chosen decisions during sample migration.
    """
    catalog = copy.deepcopy(resources.sample_package()["assets"]["catalog"])
    catalog["document"]["elements"][0]["locator"]["by"] = "testId"
    assert contracts.validate_schema("ResourceDocumentV1", catalog)
