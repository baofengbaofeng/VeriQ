"""使用存在标记和统一的空时间表达物理可选值，使数据库能区分实际记录的时间和逻辑上的缺失状态。"""

from datetime import datetime

ABSENT_TIME = datetime(1970, 1, 1)
