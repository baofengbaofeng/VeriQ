"""凭据管理与解析测试复用认证站点的数据库及 HTTP 客户端，沿用站点夹具对测试库名和建表范围的检查。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "auth"))
import runpy

site = runpy.run_path(str(Path(__file__).parents[1] / "auth" / "conftest.py"))["site"]
