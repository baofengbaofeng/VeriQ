"""Use presence flags and a unified absent-time representation for physical optional values.

The database can distinguish an actually recorded time from a logical missing state.
"""

from datetime import datetime

ABSENT_TIME = datetime(1970, 1, 1)
