"""Credential management and resolution tests reuse the authentication site's database and HTTP client.

They follow the site fixture's checks on the test database name and table scope.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

site = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))["site"]
