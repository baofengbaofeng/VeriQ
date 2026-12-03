# Device enrollment and authorization tests reuse the authentication suite's site fixture, following
# the same table-ownership checks and cleanup flow in the dedicated MySQL test database.
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

site = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))["site"]
