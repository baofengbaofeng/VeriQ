# Resource tests load the authentication suite's real HTTP site fixture, reusing its ownership checks
# before rebuilding tables in the dedicated MySQL database.
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

_auth_fixtures = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))
site = _auth_fixtures["site"]
