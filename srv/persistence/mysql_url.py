"""Parse MySQL connection URLs uniformly so the application driver, maintenance tools.

Audit replay use the same database identity and connection parameters.
"""

from dataclasses import dataclass, field
from urllib.parse import parse_qsl, unquote, urlsplit


@dataclass(frozen=True, slots=True)
class MySQLAddress:
    """Store the decoded database identifier, credentials, and driver parameters separately, hiding the password.

    Possibly sensitive options when the diagnostic object is displayed.
    """

    host: str
    port: int
    database: str
    username: str
    password: str = field(repr=False)
    query: dict[str, str] = field(repr=False)


def _has_control_character(value: str) -> bool:
    """Detect ASCII control characters in the address.

    Preventing the standard URL splitter from stripping raw characters and wrongly accepting an ambiguous connection
    target.
    """
    return any(ord(char) < 32 or ord(char) == 127 for char in value)


def parse_mysql_url(value: str) -> MySQLAddress:
    """Validate the database name, port, and single-value options of a standard MySQL URL.

    Errors describe only the format to protect connection credentials and certificate paths.
    """
    if not value.startswith("mysql://") or _has_control_character(value):
        raise ValueError("Invalid MySQL connection URL")
    try:
        parsed = urlsplit(value)
        port = parsed.port
        values = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
        database = unquote(parsed.path.removeprefix("/"), errors="strict")
        username = unquote(parsed.username or "", errors="strict")
        password = unquote(parsed.password or "", errors="strict")
    except ValueError:
        raise ValueError("Invalid MySQL connection URL") from None
    if (
        parsed.fragment
        or not database
        or "/" in database
        or port == 0
        or _has_control_character(database)
    ):
        raise ValueError("Invalid MySQL connection URL")
    options = dict(values)
    if len(options) != len(values):
        raise ValueError("Duplicate MySQL connection options are unsupported")
    return MySQLAddress(parsed.hostname or "", port or 3306, database, username, password, options)


def mysql_option_flag(value: str) -> bool:
    """Interpret the connection URL's boolean option as an explicit value, rejecting unknown spellings.

    TLS or Unicode does not unexpectedly take another meaning.
    """
    normalized = value.strip().lower()
    if normalized in {"true", "yes", "y", "on", "1"}:
        return True
    if normalized in {"false", "no", "n", "off", "0"}:
        return False
    raise ValueError("Invalid boolean MySQL connection option")
