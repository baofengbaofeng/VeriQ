"""Reuse the guarded authentication site fixture for model protocol tests.

Register the test helper modules needed to prepare workspaces and execution plans.
"""

import runpy
import sys
from pathlib import Path

root = Path(__file__).parents[1]
for directory in ["auth", "resources", "execution"]:
    sys.path.insert(0, str(root / directory))
site = runpy.run_path(str(root / "auth" / "conftest.py"))["site"]
