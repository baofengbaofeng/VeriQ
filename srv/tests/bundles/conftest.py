"""Bundle metadata and report reads reuse the real production ASGI fixture.

Tests preseed saved business facts in an isolated database.
"""

import runpy
import sys
from pathlib import Path

_auth = Path(__file__).parents[1] / "auth"
sys.path.insert(0, str(_auth))
site = runpy.run_path(str(_auth / "conftest.py"))["site"]
