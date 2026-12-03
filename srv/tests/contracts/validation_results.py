"""Invoked by a cross-language test subprocess to output a JSON array of sample names.

Server-side validation verdicts in the original order of the shared fixtures.
"""

import json
from pathlib import Path
from srv.core.contracts import validate_schema

root = Path(__file__).resolve().parents[3]
fixtures = json.loads((root / "packages/contracts/fixtures/compatibility.json").read_text())
print(
    json.dumps(
        [
            {"name": row["name"], "valid": not validate_schema(row["schema"], row["value"])}
            for row in fixtures
        ]
    )
)
