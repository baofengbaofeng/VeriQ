"""历史包元数据与报告读取复用真实生产 ASGI 夹具，测试在隔离数据库中预置已保存的业务事实。"""

import runpy
import sys
from pathlib import Path

_auth = Path(__file__).parents[1] / "auth"
sys.path.insert(0, str(_auth))
site = runpy.run_path(str(_auth / "conftest.py"))["site"]
